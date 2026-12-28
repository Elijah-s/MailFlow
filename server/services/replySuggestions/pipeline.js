'use strict';

const {inputIdentity, draftContextIdentity, canResume} = require('./checkpoint');
const {withinBudget} = require('./context');
const { Op, fn, col, where } = require('sequelize');
const { createQaService, createProviderGenerator } = require('../knowledgeQa/qaService');
const { defaultCatalog } = require('../knowledgeQa/catalog');
const { stripHtml } = require('../../utils/translationText');
const { classify } = require('./classify');
const { failure } = require('../knowledgeAdmin/errors');
const { customerKey } = require('./repeatedContact');
const { stripQuoted, findSimilarCases, createDraftV2, branchText } = require('./draftV2');

function textOf(email) { return String(email.body || '').trim() || stripHtml(email.htmlBody || ''); }

function contextOf({ email, summary, latestText, relatedEmails, priorReplies }) {
    const blocks = withinBudget([
        ...priorReplies.map(item => `此前我们的回复：\n${stripQuoted(textOf(item)).slice(0, 2000)}`),
        summary?.overviewZh && `邮件往来摘要：${summary.overviewZh}`,
        ...relatedEmails.filter(item => item).map(item => `其他客户来信（${item.receivedAt || item.date || ''}）：${item.subject || ''}\n${stripQuoted(textOf(item)).slice(0, 2000)}`),
    ], 6000);
    return [
        email?.subject ? `邮件主题：${email.subject}` : null,
        `最新客户消息：\n${latestText || '（空）'}`,
        `背景（只用于理解，不需要逐条回答）：\n${blocks.length ? blocks.join('\n\n') : '（无）'}`,
    ].filter(Boolean).join('\n\n');
}

function coverageOf(draft) {
    if (draft.caseType === 'no_reply') return 'none';
    const hasContent = Boolean(draft.replyZh) || (Array.isArray(draft.conditionalReplies) && draft.conditionalReplies.length > 0);
    if (!hasContent) return 'none';
    if (draft.caseType === 'mixed' || draft.caseType === 'account') return 'partial';
    if (draft.caseType === 'knowledge') {
        if (draft.allQuestionsGrounded === true) return 'full';
        return 'partial';
    }
    return 'partial';
}

function createPipeline({ models = require('../../models'), getAiConfig = () => require('../aiConfigStore').getAiConfig(),
    generate, generateLight, searchClient, getThreadSummary = (...args) => require('../threadSummary').getThreadSummary(...args),
    findCases = findSimilarCases, catalog, similarCasesEnabled } = {}) {
    const { AI_ASSIGNMENT, LIGHT_ASSIGNMENT, isSimilarCasesEnabled } = require('./config');
    const useSimilarCases = typeof similarCasesEnabled === 'boolean'
        ? similarCasesEnabled
        : (similarCasesEnabled !== undefined ? similarCasesEnabled === 'true' : isSimilarCasesEnabled());
    const activeCatalog = catalog || defaultCatalog();
    // 建议写稿对火山 DeepSeek 关闭思考避免 8192 思考耗尽与高延迟，备用模型保持轻度思考；轻量步骤关闭思考
    const draftReasoningMode = ({ model }) => (/^volcengine-deepseek/i.test(String(model || '').trim()) ? 'disabled' : 'low');
    const generateMain = generate || createProviderGenerator({ getAiConfig, feature: 'reply_suggestion', assignment: AI_ASSIGNMENT, reasoningMode: draftReasoningMode });
    const generateSimple = generateLight || generate
        || createProviderGenerator({ getAiConfig, feature: 'reply_suggestion', assignment: LIGHT_ASSIGNMENT, reasoningMode: 'disabled' });
    // The suggestion pipeline only uses qa question analysis and retrieval; its QA answer path is never called.
    const qa = createQaService({ models, generate: generateSimple, searchClient, getAiConfig, catalog: activeCatalog });
    const drafter = createDraftV2({ sequelize: models.sequelize, qa, generate: generateMain, getThreadSummary });
    async function run({ email, relatedEmails = [email], priorReplies = [], previousAutoReply = false, checkpoint, saveCheckpoint }) {
        const source = await models.KnowledgeMailboxSource.findOne({ where: { accountId: email.accountId } });
        if (!source?.enabled || !source.knowledgeBaseIds?.length) throw failure('这个邮箱还没有配置知识库', 409);
        const fingerprint = inputIdentity(email, relatedEmails, priorReplies, source);
        const latestText = stripQuoted(textOf(email));
        const others = relatedEmails.filter(item => item && String(item.id) !== String(email.id));
        const summary = await getThreadSummary(email.id, { cacheOnly: true, asOf: email.receivedAt }).catch(() => null);
        const kbVersion = typeof activeCatalog?.getVersion === 'function'
            ? await activeCatalog.getVersion(source.knowledgeBaseIds).catch(() => '')
            : '';
        const contextFingerprint = draftContextIdentity({ kbVersion, summary, similarCasesEnabled: useSimilarCases });
        let draft;
        if (canResume(checkpoint, fingerprint, contextFingerprint)) {
            draft = checkpoint.draft;
        } else {
            const excludeEmailIds = [...new Set([email.id, ...others.map(item => item.id)].map(Number).filter(Number.isFinite))];
            let cases = [];
            if (useSimilarCases) {
                try {
                    cases = await findCases({sequelize:models.sequelize, accountId:email.accountId, targetEmail:email,
                        limit:5, excludeEmailIds, beforeDate:email.receivedAt, replyBefore:email.receivedAt});
                } catch { /* Similar cases are optional evidence. */ }
            }
            const generated = await drafter.draft({ email, relatedEmails:others, priorReplies, knowledgeBaseIds:source.knowledgeBaseIds, cases, summary });
            const {cases:usedCases, ...fields} = generated;
            draft = {...fields, caseIds:usedCases.map(item => item.emailId)};
            if (saveCheckpoint) await saveCheckpoint({version:1, fingerprint, contextFingerprint, draft});
        }
        const chineseAnswer = draft.caseType === 'account' || draft.caseType === 'mixed'
            ? branchText(draft.conditionalReplies, draft.replyZh)
            : draft.replyZh || '';
        const context = contextOf({ email, summary, latestText, relatedEmails:others, priorReplies });
        const riskContext = [summary?.overviewZh, ...[email,...others,...priorReplies].flatMap(item =>
            [item.subject, item.body, stripHtml(item.htmlBody || '')])].join('\n');
        const categories = await models.EmailCategory.findAll({ where: { isActive: true }, attributes: ['name', 'displayName'] });
        const dispute = email.disputeInfo || await models.DisputeQueryLog.findOne({
            where: { [Op.or]: [{ emailId: email.id }, where(fn('lower', col('senderEmail')), customerKey(email.from))], hasDispute: true },
            attributes: ['id'],
        });
        const classification = await classify({ generate: generateSimple, email, context, riskContext, answer: chineseAnswer,
            references: draft.references.map(({n,title,excerpt})=>({n,title,excerpt:excerpt?.slice(0,160)})),
            categories: categories.map(category => ({ name: category.name, displayName: category.displayName || '' })), hasDispute: Boolean(dispute), previousAutoReply });
        return {
            issues: draft.issues,
            references: draft.references,
            chineseAnswer,
            customerDraft: null,
            caseDetail: {
                version: 2,
                caseType: draft.caseType,
                replyZh: draft.replyZh || '',
                mustCheck: draft.mustCheck,
                conditionalReplies: draft.conditionalReplies,
                basis: draft.basis,
                notes: draft.notes,
                caseIds: draft.caseIds,
                ...(draft.analysisIncomplete ? { analysisIncomplete: true } : {}),
                ...(Array.isArray(draft.questionResolutions) && draft.questionResolutions.length
                    ? { questionResolutions: draft.questionResolutions } : {}),
                ...(Array.isArray(draft.missingKnowledgeQuestions) && draft.missingKnowledgeQuestions.length
                    ? { missingKnowledgeQuestions: draft.missingKnowledgeQuestions } : {}),
            },
            coverage: coverageOf(draft),
            intent: draft.caseType === 'no_reply' ? 'no_reply_needed' : 'needs_reply',
            predictedCategory: classification.predictedCategory,
            riskLevel: classification.riskLevel,
            confidence: classification.confidence,
        };
    }
    return { run };
}

module.exports = { createPipeline, run: input => createPipeline().run(input) };
