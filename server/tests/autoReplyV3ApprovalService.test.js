const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const approvalService = require('../services/autoReplyV3/approvalService');

function stubMethod(object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    return () => {
        object[key] = original;
    };
}

test('AutoReply v3 feedback preserves rule and template version links', async () => {
    const calls = [];
    const restore = [
        stubMethod(models.AutoReplyFeedback, 'create', async values => {
            calls.push({ model: 'AutoReplyFeedback', values });
            return { id: 1, ...values };
        }),
        stubMethod(models.AutoReplyKnowledgeCandidate, 'create', async values => {
            calls.push({ model: 'AutoReplyKnowledgeCandidate', values });
            return { id: 2, ...values };
        }),
    ];

    try {
        const feedback = await approvalService.createFeedback({
            task: {
                id: 55,
                emailId: 101,
                draftReplyId: 202,
                ruleVersionId: 303,
                templateVersionId: 404,
                knowledgeVersionId: 505,
                taskType: 'support_review',
                account: { externalCode: 'ACCOUNT_A' },
                metadata: { reasonCodes: ['published_rule_matched'] },
                decisionPayload: {
                    autoReplyRunId: 606,
                    classification: {
                        categorySuggestion: 'usage_general_help',
                        handlingStatusSuggestion: 'pending_verification',
                        scenario: 'how_to_use',
                        riskLevel: 'low',
                    },
                },
            },
            draft: { id: 202, metadata: { autoReplyRunId: 606 } },
            actorId: 7,
            feedbackType: 'edited_approved',
            originalBody: 'original',
            finalBody: 'final',
            editSummary: 'edited',
            transaction: { id: 'tx' },
        });

        assert.equal(feedback.ruleVersionId, 303);
        assert.equal(feedback.templateVersionId, 404);
        assert.equal(feedback.knowledgeVersionId, 505);
        const feedbackCall = calls.find(call => call.model === 'AutoReplyFeedback');
        assert.equal(feedbackCall.values.ruleVersionId, 303);
        assert.equal(feedbackCall.values.templateVersionId, 404);
        assert.equal(feedbackCall.values.runId, 606);
        assert.equal(calls.find(call => call.model === 'AutoReplyKnowledgeCandidate').values.metadata.feedbackType, 'edited_approved');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 approval tasks without draft fail before sending', async () => {
    const restore = [
        stubMethod(models.sequelize, 'transaction', async callback => callback({ id: 'tx' })),
        stubMethod(models.AutoReplyApprovalTask, 'findByPk', async () => ({
            id: 77,
            status: 'pending',
            draftReply: null,
        })),
    ];

    try {
        await assert.rejects(
            () => approvalService._internal.markSending(77, 7),
            error => error.code === 'DRAFT_MISSING',
        );
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 knowledge-reference tasks require edited body before sending', () => {
    const task = {
        metadata: { requiresEditBeforeSend: true },
        draftReply: {
            body: '【内部参考，发送前必须人工编辑】\n\n额度规则说明',
            metadata: {},
        },
    };

    assert.throws(
        () => approvalService._internal.ensureEditRequiredTaskWasEdited(task, {}),
        error => error.code === 'EDIT_REQUIRED_BEFORE_SEND',
    );
    assert.throws(
        () => approvalService._internal.ensureEditRequiredTaskWasEdited(task, { body: task.draftReply.body }),
        error => error.code === 'EDIT_REQUIRED_BEFORE_SEND',
    );
    assert.throws(
        () => approvalService._internal.ensureEditRequiredTaskWasEdited(task, { body: '【内部参考，发送前必须人工编辑】\n\n我改了一点' }),
        error => error.code === 'INTERNAL_REFERENCE_MARKER_REMAINS',
    );
    assert.throws(
        () => approvalService._internal.ensureEditRequiredTaskWasEdited(task, { body: '请先把用户邮件完整截图发到内部处理渠道确认后再回复。' }),
        error => error.code === 'INTERNAL_PROCESS_CONTENT_REMAINS',
    );
    assert.doesNotThrow(
        () => approvalService._internal.ensureEditRequiredTaskWasEdited(task, { body: '您好，额度有效期和扣减规则如下...' }),
    );
});

test('AutoReply v3 edit-required approval fails before task enters sending', async () => {
    const calls = [];
    const task = {
        id: 77,
        status: 'pending',
        metadata: { requiresEditBeforeSend: true },
        draftReply: {
            id: 202,
            body: '【内部参考，发送前必须人工编辑】\n\n额度规则说明',
            status: 'pending',
            metadata: { autoReplyRunId: 606 },
        },
    };
    const restore = [
        stubMethod(models.sequelize, 'getDialect', () => 'sqlite'),
        stubMethod(models.AutoReplyApprovalTask, 'findByPk', async () => task),
        stubMethod(models.AutoReplyApprovalTask, 'update', async values => {
            calls.push({ model: 'AutoReplyApprovalTask.update', values });
        }),
    ];

    try {
        await assert.rejects(
            () => approvalService.approveTask(77, { actorId: 7 }),
            error => error.code === 'EDIT_REQUIRED_BEFORE_SEND',
        );
        assert.deepEqual(calls, []);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 approval outcome updates run and appends decision log', async () => {
    const calls = [];
    const run = {
        id: 606,
        sentEmailId: null,
        metadata: { autoReplyVersion: 'v3' },
        update: async (values, options) => {
            calls.push({ model: 'AutoReplyRun', values, options });
            Object.assign(run, values);
            return run;
        },
    };
    const restore = [
        stubMethod(models.AutoReplyRun, 'findByPk', async (id, options) => {
            calls.push({ model: 'AutoReplyRun.findByPk', id, options });
            return id === 606 ? run : null;
        }),
        stubMethod(models.AutoReplyDecisionLog, 'create', async (values, options) => {
            calls.push({ model: 'AutoReplyDecisionLog', values, options });
            return { id: 707, ...values };
        }),
    ];

    try {
        await approvalService._internal.recordRunOutcome({
            task: {
                id: 55,
                emailId: 101,
                draftReplyId: 202,
                decisionPayload: { autoReplyRunId: 606 },
                metadata: {},
            },
            draft: { id: 202, metadata: { autoReplyRunId: 606 } },
            actorId: 7,
            status: 'sent',
            decision: 'sent',
            step: 'v3_approved_sent',
            message: 'AutoReply v3 approval sent',
            sentEmail: { id: 808 },
            metadata: { feedbackType: 'approved' },
            transaction: { id: 'tx' },
        });

        const runUpdate = calls.find(call => call.model === 'AutoReplyRun');
        assert.equal(runUpdate.values.status, 'sent');
        assert.equal(runUpdate.values.decision, 'sent');
        assert.equal(runUpdate.values.sentEmailId, 808);
        assert.equal(runUpdate.values.metadata.approvalTaskId, 55);
        assert.equal(runUpdate.values.metadata.draftReplyId, 202);
        assert.equal(runUpdate.values.metadata.feedbackType, 'approved');

        const logCreate = calls.find(call => call.model === 'AutoReplyDecisionLog');
        assert.equal(logCreate.values.runId, 606);
        assert.equal(logCreate.values.step, 'v3_approved_sent');
        assert.equal(logCreate.values.data.sentEmailId, 808);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 approval validation failures mark task, draft, run, and log as error', async () => {
    const calls = [];
    const draft = {
        id: 202,
        subject: 'Re: Empty body',
        body: 'Original body',
        status: 'pending',
        metadata: { autoReplyRunId: 606 },
        update: async values => {
            calls.push({ model: 'DraftReply', values });
            Object.assign(draft, values);
            return draft;
        },
    };
    const task = {
        id: 77,
        emailId: 101,
        accountId: 7,
        draftReplyId: 202,
        status: 'pending',
        draftReply: draft,
        decisionPayload: { autoReplyRunId: 606 },
        metadata: {},
        update: async values => {
            calls.push({ model: 'AutoReplyApprovalTask', values });
            Object.assign(task, values);
            return task;
        },
        reload: async () => task,
    };
    const run = {
        id: 606,
        sentEmailId: null,
        metadata: { autoReplyVersion: 'v3' },
        update: async values => {
            calls.push({ model: 'AutoReplyRun', values });
            Object.assign(run, values);
            return run;
        },
    };
    const restore = [
        stubMethod(models.sequelize, 'getDialect', () => 'sqlite'),
        stubMethod(models.sequelize, 'transaction', async callback => callback({ id: 'tx' })),
        stubMethod(models.AutoReplyApprovalTask, 'findByPk', async () => task),
        stubMethod(models.AutoReplyRun, 'findByPk', async () => run),
        stubMethod(models.AutoReplyDecisionLog, 'create', async values => {
            calls.push({ model: 'AutoReplyDecisionLog', values });
            return { id: 707, ...values };
        }),
    ];

    try {
        await assert.rejects(
            () => approvalService.approveTask(77, { actorId: 7, body: '   ' }),
            error => error.code === 'EMPTY_BODY',
        );

        const taskUpdates = calls.filter(call => call.model === 'AutoReplyApprovalTask').map(call => call.values.status);
        assert.deepEqual(taskUpdates, ['sending', 'error']);
        assert.equal(calls.find(call => call.model === 'DraftReply').values.status, 'error');
        const runUpdate = calls.find(call => call.model === 'AutoReplyRun');
        assert.equal(runUpdate.values.status, 'error');
        assert.equal(runUpdate.values.decision, 'failed');
        assert.equal(runUpdate.values.error, '草稿正文为空，不能发送');
        const logCreate = calls.find(call => call.model === 'AutoReplyDecisionLog');
        assert.equal(logCreate.values.step, 'v3_approval_send_failed');
        assert.equal(logCreate.values.level, 'error');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});
