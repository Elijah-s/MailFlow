const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const persistence = require('../services/autoReplyV3/persistence');
const legacyAutoReplyRoutes = require('../routes/autoReply');

function stubMethod(object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    return () => {
        object[key] = original;
    };
}

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

test('AutoReply v3 persistence writes run, decision log, classification, draft, and approval task', async () => {
    const calls = [];
    const restore = [
        stubMethod(models.AutoReplyRun, 'create', async values => {
            calls.push({ model: 'AutoReplyRun', values });
            return { id: 9001, ...values };
        }),
        stubMethod(models.AutoReplyDecisionLog, 'create', async values => {
            calls.push({ model: 'AutoReplyDecisionLog', values });
            return { id: 9002, ...values };
        }),
        stubMethod(models.AutoReplyClassification, 'create', async values => {
            calls.push({ model: 'AutoReplyClassification', values });
            return { id: 9003, ...values };
        }),
        stubMethod(models.DraftReply, 'create', async values => {
            calls.push({ model: 'DraftReply', values });
            return { id: 9004, ...values };
        }),
        stubMethod(models.AutoReplyApprovalTask, 'create', async values => {
            calls.push({ model: 'AutoReplyApprovalTask', values });
            return { id: 9005, ...values };
        }),
    ];

    try {
        const email = { id: 123, accountId: 7, subject: 'Refund request', from: 'user@example.com', direction: 'incoming' };
        const result = {
            phase: 'D',
            draftOnly: true,
            decision: 'draft',
            action: 'draft',
            requiredApprovals: ['support_review'],
            reasonCodes: ['refund_first_no_dispute'],
            selectedRuleVersionId: 11,
            selectedTemplateVersionId: 22,
            classification: {
                decision: 'classified',
                categorySuggestion: 'account_refund',
                handlingStatusSuggestion: 'pending_verification',
                scenario: 'refund_first_no_dispute',
                riskLevel: 'medium',
                confidence: 0.91,
                evidence: [{ claim: 'refund', quote: 'refund request' }],
            },
            draftSuggestion: {
                subject: 'Re: Refund request',
                body: 'Hello, this is a draft-only refund reply.',
            },
            auditPayload: { decision: 'draft' },
            approvalTaskPayload: {
                taskType: 'support_review',
                priority: 50,
                decisionPayload: { decision: 'draft' },
                ruleVersionId: 11,
                templateVersionId: 22,
            },
        };

        const output = await persistence._internal.persistResult(email, result, { id: 'tx' });

        assert.equal(output.run.id, 9001);
        assert.equal(output.draft.id, 9004);
        assert.equal(output.approvalTask.id, 9005);
        assert.deepEqual(calls.map(call => call.model), [
            'AutoReplyRun',
            'AutoReplyDecisionLog',
            'AutoReplyClassification',
            'DraftReply',
            'AutoReplyApprovalTask',
        ]);
        assert.equal(calls.find(call => call.model === 'DraftReply').values.triggerType, 'auto_reply_v3');
        assert.equal(calls.find(call => call.model === 'DraftReply').values.subject, 'Re: Refund request');
        assert.equal(calls.find(call => call.model === 'DraftReply').values.body, 'Hello, this is a draft-only refund reply.');
        assert.equal(calls.find(call => call.model === 'AutoReplyApprovalTask').values.draftReplyId, 9004);
        assert.equal(calls.find(call => call.model === 'AutoReplyApprovalTask').values.status, 'pending');
        assert.equal(calls.find(call => call.model === 'AutoReplyApprovalTask').values.ruleVersionId, 11);
        assert.equal(calls.find(call => call.model === 'AutoReplyApprovalTask').values.templateVersionId, 22);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 persistence creates a visible approval task for manual-required classifier failures', async () => {
    const calls = [];
    const restore = [
        stubMethod(models.AutoReplyRun, 'create', async values => ({ id: 9101, ...values })),
        stubMethod(models.AutoReplyDecisionLog, 'create', async values => ({ id: 9102, ...values })),
        stubMethod(models.AutoReplyClassification, 'create', async values => ({ id: 9103, ...values })),
        stubMethod(models.DraftReply, 'create', async values => {
            calls.push({ model: 'DraftReply', values });
            return { id: 9104, ...values };
        }),
        stubMethod(models.AutoReplyApprovalTask, 'create', async values => {
            calls.push({ model: 'AutoReplyApprovalTask', values });
            return { id: 9105, ...values };
        }),
    ];

    try {
        const output = await persistence._internal.persistResult(
            { id: 124, accountId: 7, subject: 'Help', from: 'user@example.com', direction: 'incoming' },
            {
                phase: 'C',
                draftOnly: true,
                decision: 'manual_required',
                action: 'manual_required',
                requiredApprovals: ['support_review'],
                reasonCodes: ['classifier_not_configured'],
                classification: {
                    decision: 'manual_required',
                    riskLevel: 'unknown',
                    reasonCodes: ['classifier_not_configured'],
                },
                auditPayload: { decision: 'manual_required', reasonCodes: ['classifier_not_configured'] },
                approvalTaskPayload: {
                    taskType: 'support_review',
                    priority: 100,
                    decisionPayload: { decision: 'manual_required', reasonCodes: ['classifier_not_configured'] },
                },
            },
            { id: 'tx' },
        );

        assert.equal(output.draft, null);
        assert.equal(output.approvalTask.id, 9105);
        assert.equal(calls.some(call => call.model === 'DraftReply'), false);
        assert.equal(calls.find(call => call.model === 'AutoReplyApprovalTask').values.draftReplyId, null);
        assert.equal(calls.find(call => call.model === 'AutoReplyApprovalTask').values.taskType, 'support_review');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('legacy AutoReply v2 manual job run is blocked unless explicit legacy switch is enabled', async () => {
    const previous = process.env.AUTO_REPLY_LEGACY_MANUAL_RUN_ENABLED;
    delete process.env.AUTO_REPLY_LEGACY_MANUAL_RUN_ENABLED;

    try {
        const layer = legacyAutoReplyRoutes.stack.find(item => item.route?.path === '/auto-reply/jobs/:id/run');
        assert.ok(layer, 'legacy run route should exist');
        const handler = layer.route.stack.at(-1).handle;
        const res = createResponse();

        await handler({ params: { id: '1' }, user: { id: 1 } }, res, error => {
            throw error;
        });

        assert.equal(res.statusCode, 403);
        assert.equal(res.body.code, 'LEGACY_AUTO_REPLY_MANUAL_RUN_DISABLED');
    } finally {
        if (previous === undefined) {
            delete process.env.AUTO_REPLY_LEGACY_MANUAL_RUN_ENABLED;
        } else {
            process.env.AUTO_REPLY_LEGACY_MANUAL_RUN_ENABLED = previous;
        }
    }
});

test('AutoReply v3 persistence loadEmail reloads object inputs that lack MailAccount context', async () => {
    const fetchedEmail = {
        id: 3001,
        accountId: 7,
        subject: 'Refund request',
        MailAccount: { externalCode: 'ACCOUNT_A' },
    };
    let capturedId = null;
    const restore = [
        stubMethod(models.Email, 'findByPk', async (id, options) => {
            capturedId = id;
            assert.equal(options.include.length, 1);
            return fetchedEmail;
        }),
    ];

    try {
        const result = await persistence._internal.loadEmail(
            { id: 3001, accountId: 7, subject: 'Refund request' },
            { models },
        );

        assert.equal(capturedId, 3001);
        assert.equal(result, fetchedEmail);
        assert.equal(result.MailAccount.externalCode, 'ACCOUNT_A');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 persistence loadEmail keeps object inputs that already contain account context', async () => {
    const email = {
        id: 3002,
        accountId: 8,
        subject: 'How to use',
        MailAccount: { externalCode: 'ACCOUNT_C' },
    };
    const restore = [
        stubMethod(models.Email, 'findByPk', async () => {
            throw new Error('findByPk should not be called when MailAccount is already present');
        }),
    ];

    try {
        const result = await persistence._internal.loadEmail(email, { models });
        assert.equal(result, email);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});
