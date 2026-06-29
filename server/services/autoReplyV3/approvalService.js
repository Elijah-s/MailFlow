const {
    sequelize,
    AutoReplyApprovalTask,
    AutoReplyDecisionLog,
    AutoReplyFeedback,
    AutoReplyKnowledgeCandidate,
    AutoReplyRun,
    DraftReply,
    Email,
    MailAccount,
} = require('../../models');
const { withAdvisoryLock } = require('../dbLocks');
const { sendReplyAndPersist } = require('../replyService');
const learningCandidateBuilder = require('./learningCandidateBuilder');

function createApprovalError(message, status = 400, code = 'AUTO_REPLY_V3_APPROVAL_ERROR') {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    return error;
}

function serializeTask(task) {
    if (!task) return null;
    const data = task.toJSON ? task.toJSON() : task;
    return {
        ...data,
        email: data.email || null,
        account: data.account || null,
        draftReply: data.draftReply || null,
    };
}

async function loadApprovalTask(id, options = {}) {
    const taskId = Number(id);
    if (!Number.isInteger(taskId)) {
        throw createApprovalError('无效的审批任务 ID', 400, 'INVALID_TASK_ID');
    }

    const task = await AutoReplyApprovalTask.findByPk(taskId, {
        include: [
            {
                model: Email,
                as: 'email',
                include: [{ model: MailAccount }],
            },
            { model: DraftReply, as: 'draftReply' },
            { model: MailAccount, as: 'account' },
        ],
        transaction: options.transaction,
    });
    if (!task) throw createApprovalError('审批任务不存在', 404, 'TASK_NOT_FOUND');
    return task;
}

function ensureSendable(task) {
    if (!task.draftReply) {
        throw createApprovalError('审批任务未关联草稿，不能发送', 409, 'DRAFT_MISSING');
    }
    if (!['pending', 'error'].includes(task.status)) {
        throw createApprovalError(`审批任务当前状态为 ${task.status}，不能发送`, 409, 'INVALID_TASK_STATUS');
    }
    if (task.draftReply.status === 'sent') {
        throw createApprovalError('草稿已发送，不能重复发送', 409, 'DRAFT_ALREADY_SENT');
    }
}

function ensureEditRequiredTaskWasEdited(task, payload = {}) {
    const requiresEdit = task.metadata?.requiresEditBeforeSend === true || task.draftReply?.metadata?.requiresEditBeforeSend === true;
    if (!requiresEdit) return;

    const originalBody = String(task.draftReply?.body || '').trim();
    const finalBody = String(payload.body || '').trim();
    if (!finalBody || finalBody === originalBody) {
        throw createApprovalError('该回复来自业务资料参考，必须编辑回复正文后才能发送', 409, 'EDIT_REQUIRED_BEFORE_SEND');
    }
    if (/内部参考|发送前必须人工编辑/.test(finalBody)) {
        throw createApprovalError('请先删除内部参考标记，并改写成可以直接发送给用户的正式回复', 409, 'INTERNAL_REFERENCE_MARKER_REMAINS');
    }
    if (/内部群|对接群|支持组确认|争议处理提醒|完整截图|截图发|@[\u4e00-\u9fa5A-Za-z0-9_-]+|后台处理步骤|人工确认后再回复/.test(finalBody)) {
        throw createApprovalError('回复正文仍包含内部处理流程或内部人员信息，不能发送给用户', 409, 'INTERNAL_PROCESS_CONTENT_REMAINS');
    }
}

function resolveRunId(task, draft = null) {
    return task.decisionPayload?.autoReplyRunId || draft?.metadata?.autoReplyRunId || task.metadata?.autoReplyRunId || null;
}

async function loadLinkedRun(task, draft, transaction) {
    const runId = resolveRunId(task, draft);
    if (!runId) {
        throw createApprovalError('审批任务缺少 AutoReplyRun 关联，不能完成 v3 审计闭环', 409, 'RUN_LINK_MISSING');
    }
    const run = await AutoReplyRun.findByPk(runId, { transaction });
    if (!run) {
        throw createApprovalError('审批任务关联的 AutoReplyRun 不存在，不能完成 v3 审计闭环', 409, 'RUN_NOT_FOUND');
    }
    return run;
}

async function recordRunOutcome({ task, draft, actorId, status, decision, step, message, level = 'info', sentEmail = null, error = null, metadata = {}, transaction }) {
    const run = await loadLinkedRun(task, draft, transaction);
    const now = new Date().toISOString();
    await run.update({
        status,
        decision,
        sentEmailId: sentEmail?.id || run.sentEmailId || null,
        error: error?.message || error || null,
        metadata: {
            ...(run.metadata || {}),
            ...metadata,
            lastHumanActionAt: now,
            lastHumanActorId: actorId || null,
            approvalTaskId: task.id,
            draftReplyId: draft?.id || task.draftReplyId || null,
        },
    }, { transaction });
    await AutoReplyDecisionLog.create({
        runId: run.id,
        step,
        level,
        message,
        data: {
            taskId: task.id,
            draftReplyId: draft?.id || task.draftReplyId || null,
            actorId: actorId || null,
            status,
            decision,
            sentEmailId: sentEmail?.id || null,
            error: error?.message || error || null,
            metadata,
        },
    }, { transaction });
    return run;
}

async function markSending(taskId, actorId) {
    return sequelize.transaction(async transaction => {
        const task = await loadApprovalTask(taskId, { transaction });
        ensureSendable(task);
        await loadLinkedRun(task, task.draftReply, transaction);
        await task.update({
            status: 'sending',
            metadata: {
                ...(task.metadata || {}),
                sendingBy: actorId || null,
                sendingAt: new Date().toISOString(),
            },
        }, { transaction });
        return task.reload({ transaction });
    });
}

async function createFeedback({ task, draft, actorId, feedbackType, originalBody, finalBody, editSummary, transaction }) {
    const feedback = await AutoReplyFeedback.create({
        emailId: task.emailId,
        draftReplyId: draft?.id || task.draftReplyId || null,
        runId: task.decisionPayload?.autoReplyRunId || draft?.metadata?.autoReplyRunId || null,
        actorId: actorId || null,
        feedbackType,
        originalBody: originalBody || null,
        finalBody: finalBody || null,
        editSummary: editSummary || null,
        templateVersionId: task.templateVersionId || draft?.metadata?.templateVersionId || null,
        ruleVersionId: task.ruleVersionId || draft?.metadata?.ruleVersionId || null,
        knowledgeVersionId: task.knowledgeVersionId || null,
        metadata: {
            taskId: task.id,
            taskType: task.taskType,
            reasonCodes: task.metadata?.reasonCodes || [],
        },
    }, { transaction });

    if (['approved', 'edited_approved'].includes(feedbackType) && finalBody) {
        const candidate = learningCandidateBuilder.buildCandidateFromFeedback(feedback, {
            sourceEmailIds: [task.emailId],
            candidateType: 'knowledge',
            finalBody,
            product: task.account?.externalCode || task.decisionPayload?.classification?.product || null,
            categorySuggestion: task.decisionPayload?.classification?.categorySuggestion || null,
            handlingStatusSuggestion: task.decisionPayload?.classification?.handlingStatusSuggestion || null,
            scenario: task.decisionPayload?.classification?.scenario || null,
            riskLevel: task.decisionPayload?.classification?.riskLevel || 'medium',
        });
        await AutoReplyKnowledgeCandidate.create(candidate, { transaction });
    }

    return feedback;
}

function normalizeFinalContent(draft, payload = {}) {
    const subject = String(payload.subject ?? draft.subject ?? '').trim();
    const body = String(payload.body ?? draft.body ?? '').trim();
    if (!body) throw createApprovalError('草稿正文为空，不能发送', 400, 'EMPTY_BODY');
    return { subject, body };
}

async function approveTask(taskId, { actorId = null, subject, body, editSummary } = {}) {
    return withAdvisoryLock(sequelize, `auto-reply-v3:approval:${taskId}`, async () => {
        const pendingTask = await loadApprovalTask(taskId);
        ensureSendable(pendingTask);
        ensureEditRequiredTaskWasEdited(pendingTask, { body });
        const sendingTask = await markSending(taskId, actorId);
        const task = await loadApprovalTask(sendingTask.id);
        const draft = task.draftReply;

        try {
            const { subject: finalSubject, body: finalBody } = normalizeFinalContent(draft, { subject, body });
            const originalBody = draft.body || '';
            const edited = finalSubject !== draft.subject || finalBody !== originalBody;
            const account = task.email?.MailAccount || task.account || await MailAccount.findByPk(task.accountId);
            const { sendResult, sentEmail } = await sendReplyAndPersist({
                originalEmail: task.email,
                account,
                subject: finalSubject,
                content: finalBody,
                isHtml: false,
                actorUserId: actorId,
                source: edited ? 'auto_reply_v3_edit_approval' : 'auto_reply_v3_approval',
            });

            await sequelize.transaction(async transaction => {
                await draft.update({
                    subject: finalSubject,
                    body: finalBody,
                    status: 'sent',
                    reviewedBy: actorId,
                    reviewedAt: new Date(),
                    sentAt: sentEmail.sentAt || new Date(),
                    smtpMessageId: sendResult.messageId,
                    error: null,
                }, { transaction });
                await task.update({
                    status: 'approved',
                    resolvedBy: actorId,
                    resolvedAt: new Date(),
                    metadata: {
                        ...(task.metadata || {}),
                        sentEmailId: sentEmail.id,
                        smtpMessageId: sendResult.messageId,
                    },
                }, { transaction });
                await createFeedback({
                    task,
                    draft,
                    actorId,
                    feedbackType: edited ? 'edited_approved' : 'approved',
                    originalBody,
                    finalBody,
                    editSummary: editSummary || (edited ? '人工编辑后批准发送' : null),
                    transaction,
                });
                await recordRunOutcome({
                    task,
                    draft,
                    actorId,
                    status: 'sent',
                    decision: 'sent',
                    step: edited ? 'v3_edit_approved_sent' : 'v3_approved_sent',
                    message: edited ? 'AutoReply v3 edited approval sent' : 'AutoReply v3 approval sent',
                    sentEmail,
                    metadata: {
                        feedbackType: edited ? 'edited_approved' : 'approved',
                        smtpMessageId: sendResult.messageId,
                    },
                    transaction,
                });
            });

            return { success: true, messageId: sendResult.messageId, sentEmail, task: await loadApprovalTask(taskId) };
        } catch (error) {
            await sequelize.transaction(async transaction => {
                await task.update({
                    status: 'error',
                    metadata: {
                        ...(task.metadata || {}),
                        lastError: error.message,
                        failedAt: new Date().toISOString(),
                    },
                }, { transaction });
                await draft.update({ status: 'error', error: error.message }, { transaction });
                await recordRunOutcome({
                    task,
                    draft,
                    actorId,
                    status: 'error',
                    decision: 'failed',
                    step: 'v3_approval_send_failed',
                    level: 'error',
                    message: 'AutoReply v3 approval send failed',
                    error,
                    transaction,
                });
            });
            throw error;
        }
    });
}

async function rejectTask(taskId, { actorId = null, reason = null } = {}) {
    return withAdvisoryLock(sequelize, `auto-reply-v3:approval:${taskId}`, async () => sequelize.transaction(async transaction => {
        const task = await loadApprovalTask(taskId, { transaction });
        if (!['pending', 'error'].includes(task.status)) {
            throw createApprovalError(`审批任务当前状态为 ${task.status}，不能驳回`, 409, 'INVALID_TASK_STATUS');
        }
        const draft = task.draftReply;
        await loadLinkedRun(task, draft, transaction);
        if (draft && draft.status !== 'sent') {
            await draft.update({
                status: 'rejected',
                reviewedBy: actorId,
                reviewedAt: new Date(),
                metadata: {
                    ...(draft.metadata || {}),
                    rejectReason: reason,
                },
            }, { transaction });
        }
        await task.update({
            status: 'rejected',
            resolvedBy: actorId,
            resolvedAt: new Date(),
            metadata: {
                ...(task.metadata || {}),
                rejectReason: reason,
            },
        }, { transaction });
        await createFeedback({
            task,
            draft,
            actorId,
            feedbackType: 'rejected',
            originalBody: draft?.body || null,
            finalBody: null,
            editSummary: reason || null,
            transaction,
        });
        await recordRunOutcome({
            task,
            draft,
            actorId,
            status: 'resolved',
            decision: 'rejected',
            step: 'v3_rejected',
            message: 'AutoReply v3 approval task rejected',
            metadata: { rejectReason: reason || null },
            transaction,
        });
        return { success: true, task: await loadApprovalTask(taskId, { transaction }) };
    }));
}

module.exports = {
    approveTask,
    createFeedback,
    loadApprovalTask,
    rejectTask,
    serializeTask,
    _internal: {
        createApprovalError,
        ensureEditRequiredTaskWasEdited,
        ensureSendable,
        loadLinkedRun,
        markSending,
        normalizeFinalContent,
        recordRunOutcome,
        resolveRunId,
    },
};
