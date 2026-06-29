const { AutoReplyJob, AutoReplyRun, AutoReplyDecisionLog, Email, MailAccount, DraftReply } = require('../../models');
const { runPreflight, detectHighRisk, getEmailText } = require('./preflight');
const { callMultimodal } = require('./llm');
const { buildSystemPrompt, buildUserPrompt } = require('./promptBuilder');
const { extractFromEmail } = require('./attachmentExtractor');
const { getVault } = require('./knowledgeLoader');
const { scanReply: scanFacts, loadFacts } = require('./factsScanner');
const { checkOutput: checkGuard } = require('./sendGuard');
const { sendReplyAndPersist } = require('../replyService');

async function logDecision(runId, step, message, data = null, level = 'info') {
    return AutoReplyDecisionLog.create({ runId, step, message, data, level });
}

async function createManualDraft(run, reason = 'auto_reply_blocked') {
    if (!run.generatedBody) return null;
    const existing = await DraftReply.findOne({ where: { emailId: run.emailId, status: 'pending' } });
    if (existing) return existing;
    return DraftReply.create({
        emailId: run.emailId,
        accountId: run.accountId,
        subject: run.generatedSubject || 'Re:',
        body: run.generatedBody,
        zhReview: run.zhReview || `自动回复未发送，原因：${reason}`,
        status: 'pending',
        triggerType: 'auto_reply_blocked',
        providerId: run.providerId,
        model: run.model,
        knowledgeVersion: run.knowledgeVersion,
        metadata: { autoReplyRunId: run.id, reason },
    });
}

function decideAction(confidence, config) {
    const autoSendThreshold = config.confidence?.autoSend ?? 0.92;
    const draftThreshold = config.confidence?.draft ?? 0.75;

    if (confidence >= autoSendThreshold) return 'auto_send';
    if (confidence >= draftThreshold) return 'draft';
    return 'manual_required';
}

async function processJob(jobId) {
    const job = await AutoReplyJob.findByPk(jobId, {
        include: [
            { model: Email, as: 'email', include: [{ model: MailAccount }] },
        ],
    });
    if (!job) {
        const error = new Error('自动回复任务不存在');
        error.status = 404;
        throw error;
    }

    await job.update({ status: 'running', startedAt: new Date(), attempts: job.attempts + 1 });

    const email = job.email;
    const run = await AutoReplyRun.create({
        jobId: job.id,
        emailId: job.emailId,
        accountId: job.accountId,
        status: 'running',
        decision: 'manual_required',
    });

    try {
        const preflight = await runPreflight(email);
        await logDecision(run.id, 'preflight', preflight.allowed ? '预检通过' : '预检阻断', { reasons: preflight.reasons });

        if (!preflight.allowed) {
            await run.update({ status: 'manual_required', decision: 'manual_required', riskReasons: preflight.reasons });
            await job.update({ status: 'manual_required', finishedAt: new Date(), lastError: preflight.reasons.join(',') });
            return run.reload();
        }

        // Layer 1.1: 多语言高风险关键词检测
        const emailText = getEmailText(email);
        const highRisk = detectHighRisk(emailText, email.language || 'en');
        if (highRisk.blocked) {
            await logDecision(run.id, 'high_risk', `高风险关键词: ${highRisk.keyword}`, highRisk);
            await run.update({
                status: 'manual_required',
                decision: 'manual_required',
                riskLevel: 'high',
                riskReasons: ['high_risk_keyword', highRisk.keyword],
            });
            await job.update({ status: 'manual_required', finishedAt: new Date(), lastError: `high_risk: ${highRisk.keyword}` });
            return run.reload();
        }

        // 附件提取
        const { images, audios } = extractFromEmail(email);
        await logDecision(run.id, 'attachments', `提取 ${images.length} 张图片, ${audios.length} 段音频`, { imageCount: images.length, audioCount: audios.length });

        // 加载知识库和 facts
        const vault = getVault();
        const facts = loadFacts();

        // 多模态 LLM 调用
        const systemPrompt = buildSystemPrompt(facts);
        const userPrompt = buildUserPrompt(email, vault.text);

        let llmResult;
        try {
            llmResult = await callMultimodal({
                systemPrompt,
                userPrompt,
                images,
                audios,
                config: preflight.config,
            });
            await logDecision(run.id, 'llm', 'LLM 调用完成', {
                canAutoReply: llmResult.canAutoReply,
                confidence: llmResult.confidence,
                intent: llmResult.intent,
                evidenceCount: llmResult.evidence?.length || 0,
            });
        } catch (error) {
            await logDecision(run.id, 'llm_error', error.message, null, 'error');
            await run.update({ status: 'failed', decision: 'failed', error: error.message });
            await job.update({ status: 'failed', finishedAt: new Date(), lastError: error.message });
            return run.reload();
        }

        // Layer 2: Evidence 校验（简化版 - 检查 evidence 是否存在且 quote 长度足够）
        const evidenceCheck = verifyEvidence(llmResult.evidence, vault.text);
        await logDecision(run.id, 'evidence_check', evidenceCheck.passed ? 'Evidence 校验通过' : 'Evidence 校验失败', evidenceCheck);

        if (!evidenceCheck.passed) {
            await run.update({
                status: 'manual_required',
                decision: 'manual_required',
                riskReasons: ['hallucinated_evidence'],
                verificationResult: { evidenceCheck },
            });
            await createManualDraft(run, 'hallucinated_evidence');
            await job.update({ status: 'manual_required', finishedAt: new Date(), lastError: 'hallucinated_evidence' });
            return run.reload();
        }

        // Layer 1.2: 输出扫描
        const factsCheck = scanFacts(llmResult.reply, facts);
        const guardCheck = checkGuard(llmResult.reply);
        await logDecision(run.id, 'output_check', (factsCheck.passed && guardCheck.passed) ? '输出校验通过' : '输出校验失败', { factsCheck, guardCheck });

        if (!factsCheck.passed || !guardCheck.passed) {
            await run.update({
                status: 'manual_required',
                decision: 'manual_required',
                riskReasons: ['output_violation'],
                verificationResult: { factsCheck, guardCheck },
            });
            await createManualDraft(run, 'output_violation');
            await job.update({ status: 'manual_required', finishedAt: new Date(), lastError: 'output_violation' });
            return run.reload();
        }

        // Layer 3: 置信度门
        const action = decideAction(llmResult.confidence, preflight.config);
        await logDecision(run.id, 'confidence_gate', `置信度 ${(llmResult.confidence * 100).toFixed(1)}% → ${action}`, { confidence: llmResult.confidence, action });

        await run.update({
            status: action === 'auto_send' ? 'guard_passed' : 'manual_required',
            decision: action,
            riskLevel: preflight.riskLevel,
            confidence: llmResult.confidence,
            language: llmResult.language,
            intent: llmResult.intent,
            knowledgeRefs: llmResult.evidence,
            verificationResult: { evidenceCheck, factsCheck, guardCheck },
            attachmentsUsed: { imageCount: images.length, audioCount: audios.length },
            generatedSubject: `Re: ${email.subject || ''}`,
            generatedBody: llmResult.reply,
            evidence: llmResult.evidence,
            providerId: preflight.config.model?.multimodal?.provider || null,
            model: preflight.config.model?.multimodal?.model || null,
        });

        if (action !== 'auto_send') {
            await createManualDraft(run, `confidence_${action}`);
            await job.update({ status: 'manual_required', finishedAt: new Date(), lastError: `confidence_${action}` });
            return run.reload();
        }

        // 自动发送
        const { sentEmail } = await sendReplyAndPersist({
            originalEmail: email,
            account: email.MailAccount,
            subject: `Re: ${email.subject || ''}`,
            content: llmResult.reply,
            actorUserId: null,
            source: 'auto_reply',
        });

        await run.update({ status: 'sent', decision: 'auto_sent', sentEmailId: sentEmail.id });
        await job.update({ status: 'sent', finishedAt: new Date(), lastError: null });
        await logDecision(run.id, 'send', '自动回复已发送', { sentEmailId: sentEmail.id });
        return run.reload();
    } catch (error) {
        await run.update({ status: 'failed', decision: 'failed', error: error.message });
        await job.update({ status: 'failed', finishedAt: new Date(), lastError: error.message });
        await logDecision(run.id, 'error', error.message, null, 'error');
        throw error;
    }
}

function verifyEvidence(evidence, knowledgeBaseText) {
    if (!Array.isArray(evidence) || evidence.length === 0) {
        return { passed: false, reason: 'no_evidence_provided', details: [] };
    }

    const normalizedKB = knowledgeBaseText.toLowerCase().replace(/\s+/g, ' ').trim();
    const details = [];
    let allPassed = true;

    for (const ev of evidence) {
        if (!ev.quote || ev.quote.length < 10) {
            details.push({ claim: ev.claim, status: 'quote_too_short' });
            allPassed = false;
            continue;
        }
        const normalizedQuote = ev.quote.toLowerCase().replace(/\s+/g, ' ').trim();
        const found = normalizedKB.includes(normalizedQuote);
        details.push({ claim: ev.claim, status: found ? 'verified' : 'not_in_kb', quote: ev.quote });
        if (!found) allPassed = false;
    }

    return { passed: allPassed, details };
}

async function listRuns({ limit = 50, decision } = {}) {
    const where = {};
    if (decision) where.decision = decision;
    return AutoReplyRun.findAll({
        where,
        order: [['createdAt', 'DESC']],
        limit: Math.min(Number(limit) || 50, 200),
        include: [{ model: Email, as: 'email' }],
    });
}

module.exports = {
    processJob,
    listRuns,
    createManualDraft,
    decideAction,
    verifyEvidence,
};
