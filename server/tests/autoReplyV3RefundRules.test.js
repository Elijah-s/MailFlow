const test = require('node:test');
const assert = require('node:assert/strict');

const disputeState = require('../services/autoReplyV3/disputeState');
const refundRules = require('../services/autoReplyV3/refundRules');
const orchestrator = require('../services/autoReplyV3/orchestrator');

const enabledConfig = {
    isV3Killed: () => false,
    isV3Enabled: () => true,
    isV3DraftOnly: () => true,
};

test('v3 dispute state is pending when current email has no log inside wait window', () => {
    const result = disputeState.deriveDisputeState([], {
        email: { createdAt: '2026-06-03T00:00:00.000Z' },
        nowMs: new Date('2026-06-03T00:00:30.000Z').getTime(),
        waitMs: 120000,
    });

    assert.equal(result.status, 'pending');
    assert.ok(result.reasonCodes.includes('dispute_query_pending'));
});

test('v3 dispute state is missing when current email has no log after wait window', () => {
    const result = disputeState.deriveDisputeState([], {
        email: { createdAt: '2026-06-03T00:00:00.000Z' },
        nowMs: new Date('2026-06-03T00:03:00.000Z').getTime(),
        waitMs: 120000,
    });

    assert.equal(result.status, 'missing');
    assert.ok(result.reasonCodes.includes('dispute_query_missing'));
});

test('v3 dispute state uses current email latest error and does not fallback to older success', () => {
    const result = disputeState.deriveDisputeState([
        { id: 1, hasDispute: false, error: null, queriedAt: '2026-06-03T00:00:00.000Z' },
        { id: 2, hasDispute: false, error: 'API_NOT_CONFIGURED', queriedAt: '2026-06-03T00:01:00.000Z' },
    ], {
        email: { createdAt: '2026-06-03T00:00:00.000Z' },
        nowMs: new Date('2026-06-03T00:01:30.000Z').getTime(),
    });

    assert.equal(result.status, 'error');
    assert.equal(result.latestLog.error, 'API_NOT_CONFIGURED');
});

test('v3 dispute state maps successful hasDispute logs', () => {
    assert.equal(disputeState.deriveDisputeState([
        { id: 1, hasDispute: true, error: null, queriedAt: '2026-06-03T00:00:00.000Z' },
    ]).status, 'has_dispute');

    assert.equal(disputeState.deriveDisputeState([
        { id: 2, hasDispute: false, error: null, queriedAt: '2026-06-03T00:00:00.000Z' },
    ]).status, 'no_dispute');
});

test('v3 refund workflow sends existing disputes to operations review', () => {
    const result = refundRules.evaluateRefundWorkflow({
        text: 'I want a refund.',
        disputeState: { status: 'has_dispute' },
    });

    assert.equal(result.decision, 'operations_review_required');
    assert.deepEqual(result.requiredApprovals, ['operations_review']);
    assert.equal(result.templateKey, null);
});

test('v3 refund workflow sends bank or chargeback threats to operations review', () => {
    const result = refundRules.evaluateRefundWorkflow({
        text: 'Refund me or I will file a dispute with my bank.',
        disputeState: { status: 'no_dispute' },
    });

    assert.equal(result.decision, 'operations_review_required');
    assert.ok(result.reasonCodes.includes('bank_dispute_threat_detected'));
});

test('v3 refund workflow never drafts while dispute query is pending, errored, or missing', () => {
    for (const status of ['pending', 'error', 'missing']) {
        const result = refundRules.evaluateRefundWorkflow({
            text: 'Please refund my subscription.',
            disputeState: { status },
        });

        assert.notEqual(result.decision, 'draft');
        assert.equal(result.templateKey, null);
        if (['error', 'missing'].includes(status)) {
            assert.equal(result.decision, 'manual_required');
            assert.deepEqual(result.requiredApprovals, ['support_review']);
        }
    }
});

test('v3 refund workflow sends repeated refund contacts to support review', () => {
    const result = refundRules.evaluateRefundWorkflow({
        text: 'Please refund my subscription.',
        disputeState: { status: 'no_dispute' },
        priorRefundContacts: 1,
    });

    assert.equal(result.decision, 'support_review_required');
    assert.deepEqual(result.requiredApprovals, ['support_review']);
});

test('v3 refund workflow drafts fixed template only for first no-dispute no-threat refund', () => {
    const result = refundRules.evaluateRefundWorkflow({
        text: 'Please refund my subscription.',
        disputeState: { status: 'no_dispute' },
        priorRefundContacts: 0,
    });

    assert.equal(result.decision, 'draft');
    assert.equal(result.action, 'draft');
    assert.equal(result.templateKey, 'refund_request.initial');
});

test('v3 refund workflow picks downgrade fixed template', () => {
    const result = refundRules.evaluateRefundWorkflow({
        text: 'I bought an annual subscription by mistake. Please downgrade it to monthly and refund the difference.',
        disputeState: { status: 'no_dispute' },
        priorRefundContacts: 0,
    });

    assert.equal(result.decision, 'draft');
    assert.equal(result.templateKey, 'downgrade_refund.initial');
});

test('v3 orchestrator handles refund workflow before generic rule engine', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 1001,
        direction: 'incoming',
        subject: 'Refund request',
        text: 'Please refund my subscription.',
        createdAt: '2026-06-03T00:00:00.000Z',
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'account_refund', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'account_refund',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'refund_request',
            riskLevel: 'medium',
            confidence: 0.9,
        }),
        loadDisputeLogsForEmail: async () => [
            { id: 9, emailId: 1001, hasDispute: false, error: null, queriedAt: '2026-06-03T00:01:00.000Z' },
        ],
        loadPublishedTemplateVersions: async () => [],
        loadPublishedKnowledgeVersions: async () => [],
        ruleEngine: {
            evaluateRules: () => {
                throw new Error('generic rule engine must not run for refund workflow');
            },
        },
    });

    assert.equal(result.phase, 'D');
    assert.equal(result.decision, 'draft');
    assert.equal(result.action, 'draft');
    assert.equal(result.templateKey, 'refund_request.initial');
    assert.equal(result.selectedRuleVersionId, null);
    assert.equal(result.selectedTemplateVersionId, null);
    assert.equal(result.approvalTaskPayload, null);
});

test('v3 refund orchestrator resolves fixed template from default published catalog', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 1002,
        direction: 'incoming',
        accountId: 7,
        subject: 'Refund request',
        text: 'Please refund my subscription.',
        createdAt: '2026-06-03T00:00:00.000Z',
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'account_refund', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'account_refund',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'refund_request',
            riskLevel: 'medium',
            confidence: 0.9,
        }),
        loadDisputeLogsForEmail: async () => [
            { id: 10, emailId: 1002, hasDispute: false, error: null, queriedAt: '2026-06-03T00:01:00.000Z' },
        ],
        loadPublishedKnowledgeVersions: async () => [],
        models: {
            ReplyTemplate: {},
            ReplyTemplateVersion: {
                findAll: async () => [
                    {
                        id: 90,
                        status: 'published',
                        template: {
                            key: 'refund_request.initial',
                            accountId: null,
                            currentVersionId: 90,
                        },
                    },
                ],
            },
        },
    });

    assert.equal(result.phase, 'D');
    assert.equal(result.decision, 'draft');
    assert.equal(result.templateKey, 'refund_request.initial');
    assert.equal(result.selectedTemplateVersionId, 90);
    assert.equal(result.templateResolution.id, 90);
});

test('v3 refund orchestrator appends matched published knowledge to fixed template draft', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 1003,
        direction: 'incoming',
        accountId: 7,
        subject: 'Refund request',
        text: 'Please refund my subscription.',
        createdAt: '2026-06-03T00:00:00.000Z',
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'account_refund', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'account_refund',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'refund_request',
            riskLevel: 'medium',
            confidence: 0.9,
        }),
        loadDisputeLogsForEmail: async () => [
            { id: 11, emailId: 1003, hasDispute: false, error: null, queriedAt: '2026-06-03T00:01:00.000Z' },
        ],
        loadPublishedTemplateVersions: async () => [{
            id: 90,
            status: 'published',
            subject: 'Re: Refund request',
            body: 'We understand your request, but subscriptions are final.',
            variables: [],
            template: { key: 'refund_request.initial', currentVersionId: 90 },
        }],
        loadPublishedKnowledgeVersions: async () => [{
            id: 92,
            title: '退款补充规则',
            sourceType: 'operator_submission',
            contentZh: '首次退款且无争议记录时，婉拒并引导用户提供问题详情。',
            status: 'published',
        }],
    });

    assert.equal(result.phase, 'D');
    assert.equal(result.decision, 'approval_required');
    assert.equal(result.requiresEditBeforeSend, true);
    assert.equal(result.selectedKnowledgeVersionId, 92);
    assert.match(result.draftSuggestion.body, /subscriptions are final/);
    assert.doesNotMatch(result.draftSuggestion.body, /内部参考/);
    assert.doesNotMatch(result.draftSuggestion.body, /首次退款且无争议记录/);
    assert.match(result.draftSuggestion.internalReference, /首次退款且无争议记录/);
});

test('v3 refund orchestrator default catalog matches high-risk operator refund knowledge for medium classifier risk', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 1004,
        direction: 'incoming',
        accountId: 7,
        subject: 'Refund request',
        text: 'Please refund my subscription.',
        createdAt: '2026-06-03T00:00:00.000Z',
        MailAccount: { externalCode: 'ACCOUNT_A' },
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'account_refund', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'account_refund',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'refund_request',
            riskLevel: 'medium',
            confidence: 0.9,
        }),
        loadDisputeLogsForEmail: async () => [
            { id: 12, emailId: 1004, hasDispute: false, error: null, queriedAt: '2026-06-03T00:01:00.000Z' },
        ],
        loadPublishedTemplateVersions: async () => [{
            id: 90,
            status: 'published',
            subject: 'Re: Refund request',
            body: 'We understand your request, but subscriptions are final.',
            variables: [],
            template: { key: 'refund_request.initial', currentVersionId: 90 },
        }],
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [{
                    id: 93,
                    title: '退款运营补充资料',
                    sourceType: 'operator_submission',
                    product: 'ACCOUNT_A',
                    scenario: 'refund_request',
                    riskLevel: 'high',
                    categoryCondition: { names: ['account_refund'] },
                    contentZh: '没有争议记录的一次退款，婉拒并引导用户说明问题。',
                    status: 'published',
                }],
            },
        },
    });

    assert.equal(result.decision, 'approval_required');
    assert.equal(result.requiresEditBeforeSend, true);
    assert.equal(result.selectedKnowledgeVersionId, 93);
    assert.match(result.draftSuggestion.body, /subscriptions are final/);
    assert.doesNotMatch(result.draftSuggestion.body, /没有争议记录/);
    assert.match(result.draftSuggestion.internalReference, /没有争议记录/);
});

test('v3 refund orchestrator uses detected refund scenario for knowledge lookup even when classifier scenario drifts', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 1005,
        direction: 'incoming',
        accountId: 7,
        subject: 'Refund request',
        text: 'Please refund my subscription.',
        createdAt: '2026-06-03T00:00:00.000Z',
        MailAccount: { externalCode: 'ACCOUNT_A' },
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'account_refund', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'account_refund',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'general',
            riskLevel: 'medium',
            confidence: 0.9,
        }),
        loadDisputeLogsForEmail: async () => [
            { id: 13, emailId: 1005, hasDispute: false, error: null, queriedAt: '2026-06-03T00:01:00.000Z' },
        ],
        loadPublishedTemplateVersions: async () => [{
            id: 90,
            status: 'published',
            subject: 'Re: Refund request',
            body: 'We understand your request, but subscriptions are final.',
            variables: [],
            template: { key: 'refund_request.initial', currentVersionId: 90 },
        }],
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [{
                    id: 94,
                    title: '退款运营资料',
                    sourceType: 'operator_submission',
                    product: 'ACCOUNT_A',
                    scenario: 'billing_refund_cancellation_dispute',
                    riskLevel: 'high',
                    categoryCondition: { names: ['account_refund'] },
                    contentZh: '退款场景即使分类漂移，也必须给到人工改写参考。',
                    status: 'published',
                }],
            },
        },
    });

    assert.equal(result.refundWorkflow.scenario, 'refund_request');
    assert.equal(result.selectedKnowledgeVersionId, 94);
    assert.match(result.draftSuggestion.internalReference, /人工改写参考/);
});
