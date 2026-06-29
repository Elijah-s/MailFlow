const { Op } = require('sequelize');
const {
    sequelize,
    AutoReplyApprovalTask,
    AutoReplyClassification,
    AutoReplyDecisionLog,
    AutoReplyRun,
    DraftReply,
    Email,
    EmailCategory,
    MailAccount,
} = require('../../models');
const { withAdvisoryLock } = require('../dbLocks');
const orchestrator = require('./orchestrator');
const templateRenderer = require('./templateRenderer');

const ACTIVE_APPROVAL_STATUSES = ['pending', 'sending', 'error'];
const HANDLING_STATUSES = ['replied_closed', 'replied_followup', 'pending_verification', 'on_hold', 'open'];

function toPlain(record) {
    if (!record) return record;
    if (typeof record.get === 'function') return record.get({ plain: true });
    if (typeof record.toJSON === 'function') return record.toJSON();
    return record;
}

function getSubjectForDraft(email, rendered = {}) {
    const renderedSubject = String(rendered.subject || '').trim();
    if (renderedSubject) return renderedSubject;
    const subject = String(email?.subject || '').trim();
    return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

function getDraftBody(result = {}) {
    if (result.draftSuggestion?.body) return result.draftSuggestion.body;
    if (result.templateResolution?.body) {
        return templateRenderer.renderTemplateVersion(result.templateResolution, buildTemplateVariables(result.email || {}, result.classification || {})).body;
    }
    return null;
}

function buildTemplateVariables(email = {}, classification = {}) {
    return {
        userEmail: email.from || '',
        userName: email.fromName || email.from || '',
        subject: email.subject || '',
        category: classification.categorySuggestion || '',
        scenario: classification.scenario || '',
    };
}

function buildDraftReview(result = {}) {
    const reasonCodes = (result.reasonCodes || []).join(', ') || 'none';
    const approvals = (result.requiredApprovals || []).join(', ') || 'draft_review';
    const knowledgeTitles = Array.isArray(result.knowledgeRefs)
        ? result.knowledgeRefs.map(item => item?.title).filter(Boolean).join('、')
        : '';
    const internalReference = String(result.draftSuggestion?.internalReference || result.internalReference || '').trim();
    return [
        'AutoReply v3 draft-only 草稿，需人工确认后发送。',
        `决策：${result.decision || 'manual_required'} / 动作：${result.action || 'manual_required'}`,
        `审批：${approvals}`,
        `原因：${reasonCodes}`,
        result.requiresEditBeforeSend ? '注意：该草稿来自业务资料参考，必须人工改写为可直接发送给用户的正式回复。不要发送内部参考原文。' : '',
        knowledgeTitles ? `参考资料：${knowledgeTitles}` : '',
        internalReference ? `内部参考资料：\n${internalReference}` : '',
    ].filter(Boolean).join('\n');
}

async function loadEmail(emailOrId, options = {}) {
    if (emailOrId && typeof emailOrId === 'object' && emailOrId.id) {
        const hasAccountContext = Boolean(emailOrId.MailAccount || emailOrId.account || emailOrId.Account);
        if (hasAccountContext) return emailOrId;
        // IMAP auto-trigger passes the freshly created Email row without includes.
        // Reload it here so runtime product scoping can still resolve externalCode.
        emailOrId = emailOrId.id;
    }
    const emailId = Number(emailOrId);
    if (!Number.isInteger(emailId)) {
        const error = new Error('无效的邮件 ID');
        error.status = 400;
        throw error;
    }
    const email = await (options.models?.Email || Email).findByPk(emailId, {
        include: [{ model: options.models?.MailAccount || MailAccount }],
    });
    if (!email) {
        const error = new Error('邮件不存在');
        error.status = 404;
        throw error;
    }
    return email;
}

async function loadCategories() {
    return EmailCategory.findAll({
        where: { isActive: true },
        order: [['sortOrder', 'ASC']],
    });
}

async function findActiveApproval(emailId, transaction) {
    return AutoReplyApprovalTask.findOne({
        where: {
            emailId,
            status: { [Op.in]: ACTIVE_APPROVAL_STATUSES },
        },
        include: [
            { model: DraftReply, as: 'draftReply' },
            { model: Email, as: 'email' },
        ],
        order: [['createdAt', 'DESC'], ['id', 'DESC']],
        transaction,
    });
}

async function createDecisionLog(run, result, transaction) {
    return AutoReplyDecisionLog.create({
        runId: run.id,
        step: 'v3_decision',
        level: result.decision === 'failed' ? 'error' : 'info',
        message: `AutoReply v3 decision: ${result.decision || 'manual_required'}`,
        data: result.auditPayload || result,
    }, { transaction });
}

async function createClassification(email, run, result, transaction) {
    const classification = result.classification || {};
    return AutoReplyClassification.create({
        emailId: email.id,
        runId: run.id,
        categorySuggestion: classification.categorySuggestion || null,
        handlingStatusSuggestion: classification.handlingStatusSuggestion || null,
        scenario: classification.scenario || null,
        riskLevel: classification.riskLevel || 'unknown',
        confidence: classification.confidence ?? null,
        status: classification.decision === 'classified' ? 'suggested' : 'manual_required',
        model: classification.model || null,
        classifierVersion: classification.classifierVersion || null,
        evidence: classification.evidence || [],
        metadata: {
            decision: classification.decision || null,
            reasonCodes: classification.reasonCodes || [],
        },
    }, { transaction });
}

async function createDraftIfNeeded(email, run, result, transaction) {
    const resultWithEmail = { ...result, email };
    let rendered = result.draftSuggestion || null;
    if (!rendered && result.templateResolution?.body) {
        rendered = templateRenderer.renderTemplateVersion(
            result.templateResolution,
            buildTemplateVariables(email, result.classification || {}),
        );
    }
    const body = rendered?.body || getDraftBody(resultWithEmail);
    if (!body) return null;

    return DraftReply.create({
        emailId: email.id,
        accountId: email.accountId,
        subject: getSubjectForDraft(email, rendered || {}),
        body,
        zhReview: buildDraftReview(result),
        status: 'pending',
        triggerType: 'auto_reply_v3',
        providerId: result.classification?.providerId || null,
        model: result.classification?.model || null,
        knowledgeVersion: result.selectedKnowledgeVersionId ? String(result.selectedKnowledgeVersionId) : null,
        aiResponseRaw: JSON.stringify(result.auditPayload || result),
        metadata: {
            autoReplyVersion: 'v3',
            autoReplyRunId: run.id,
            decision: result.decision || null,
            action: result.action || null,
            reasonCodes: result.reasonCodes || [],
            requiredApprovals: result.requiredApprovals || [],
            ruleVersionId: result.selectedRuleVersionId || null,
            templateVersionId: result.selectedTemplateVersionId || null,
            knowledgeVersionId: result.selectedKnowledgeVersionId || null,
            knowledgeRefs: result.knowledgeRefs || [],
            templateKey: result.templateKey || null,
            requiresEditBeforeSend: result.requiresEditBeforeSend === true,
            internalReference: rendered?.internalReference || null,
        },
    }, { transaction });
}

async function createApprovalTaskIfNeeded(email, draft, run, result, transaction) {
    const approvalPayload = result.approvalTaskPayload || null;
    const requiredApprovals = Array.isArray(result.requiredApprovals) ? result.requiredApprovals : [];
    if (!approvalPayload && !draft && requiredApprovals.length === 0) return null;

    const taskType = approvalPayload?.taskType || requiredApprovals[0] || 'draft_review';
    return AutoReplyApprovalTask.create({
        emailId: email.id,
        draftReplyId: draft?.id || null,
        accountId: email.accountId,
        taskType,
        status: 'pending',
        priority: approvalPayload?.priority || (result.classification?.riskLevel === 'high' ? 10 : 100),
        decisionPayload: {
            ...(approvalPayload?.decisionPayload || result.auditPayload || {}),
            autoReplyRunId: run.id,
        },
        ruleVersionId: approvalPayload?.ruleVersionId || result.selectedRuleVersionId || null,
        templateVersionId: approvalPayload?.templateVersionId || result.selectedTemplateVersionId || null,
        knowledgeVersionId: approvalPayload?.knowledgeVersionId || result.selectedKnowledgeVersionId || null,
        metadata: {
            ...(approvalPayload?.metadata || {}),
            reasonCodes: result.reasonCodes || [],
            decision: result.decision || null,
            action: result.action || null,
            knowledgeRefs: result.knowledgeRefs || [],
            requiresEditBeforeSend: result.requiresEditBeforeSend === true,
        },
    }, { transaction });
}

async function persistResult(email, result, transaction) {
    const classification = result.classification || {};
    const run = await AutoReplyRun.create({
        emailId: email.id,
        accountId: email.accountId,
        status: result.skipped ? 'skipped' : 'draft_only',
        decision: result.decision || (result.skipped ? 'skipped' : 'manual_required'),
        riskLevel: classification.riskLevel || 'unknown',
        confidence: classification.confidence ?? null,
        language: classification.language || null,
        knowledgeVersion: result.selectedKnowledgeVersionId ? String(result.selectedKnowledgeVersionId) : null,
        knowledgeRefs: result.knowledgeRefs || [],
        riskReasons: result.reasonCodes || [],
        replyPlan: {
            phase: result.phase || null,
            action: result.action || null,
            requiredApprovals: result.requiredApprovals || [],
            templateKey: result.templateKey || null,
        },
        evidence: classification.evidence || result.evidence || null,
        generatedSubject: result.draftSuggestion?.subject || result.templateResolution?.subject || null,
        generatedBody: result.draftSuggestion?.body || result.templateResolution?.body || null,
        zhReview: buildDraftReview(result),
        metadata: {
            autoReplyVersion: 'v3',
            auditPayload: result.auditPayload || null,
            disputeState: result.disputeState || null,
            refundWorkflow: result.refundWorkflow || null,
            templateResolution: result.templateResolution ? {
                id: result.templateResolution.id,
                key: result.templateResolution.template?.key || result.templateKey || null,
            } : null,
        },
    }, { transaction });

    await createDecisionLog(run, result, transaction);
    await createClassification(email, run, result, transaction);
    const draft = await createDraftIfNeeded(email, run, result, transaction);
    const approvalTask = await createApprovalTaskIfNeeded(email, draft, run, result, transaction);

    return { run, draft, approvalTask, result };
}

async function processIncomingEmail(emailOrId, options = {}) {
    const email = await loadEmail(emailOrId, options);
    const db = options.sequelize || sequelize;
    const lockName = `auto-reply-v3:email:${email.id}`;

    return withAdvisoryLock(db, lockName, async () => db.transaction(async transaction => {
        const activeApproval = await findActiveApproval(email.id, transaction);
        if (activeApproval) {
            return {
                skipped: true,
                reason: 'active_approval_exists',
                approvalTask: activeApproval,
                draft: activeApproval.draftReply || null,
            };
        }

        const result = await (options.orchestrator || orchestrator).onIncomingEmailSaved(email, {
            ...options.orchestratorDeps,
            models: options.models,
            loadCategories: options.loadCategories || loadCategories,
            allowedHandlingStatuses: HANDLING_STATUSES,
        });

        if (result.skipped) {
            return { skipped: true, reason: result.reason, result };
        }

        return persistResult(email, result, transaction);
    }));
}

module.exports = {
    ACTIVE_APPROVAL_STATUSES,
    HANDLING_STATUSES,
    processIncomingEmail,
    _internal: {
        buildDraftReview,
        buildTemplateVariables,
        createApprovalTaskIfNeeded,
        createClassification,
        createDecisionLog,
        createDraftIfNeeded,
        findActiveApproval,
        getDraftBody,
        getSubjectForDraft,
        loadEmail,
        persistResult,
        toPlain,
    },
};
