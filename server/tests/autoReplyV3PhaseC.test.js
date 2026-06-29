const test = require('node:test');
const assert = require('node:assert/strict');

const classifier = require('../services/autoReplyV3/classifier');
const ruleEngine = require('../services/autoReplyV3/ruleEngine');
const audit = require('../services/autoReplyV3/audit');
const orchestrator = require('../services/autoReplyV3/orchestrator');

const enabledConfig = {
    isV3Killed: () => false,
    isV3Enabled: () => true,
    isV3DraftOnly: () => true,
};

test('v3 classifier rejects unknown category suggestions', () => {
    const result = classifier.normalizeClassificationResult({
        categorySuggestion: 'unknown_type',
        handlingStatusSuggestion: 'pending_verification',
        riskLevel: 'low',
        confidence: 0.8,
    }, {
        categories: [{ name: 'account_refund', isActive: true }],
    });

    assert.equal(result.decision, 'manual_required');
    assert.equal(result.categorySuggestion, 'unknown_type');
    assert.ok(result.reasonCodes.includes('unknown_category'));
});

test('v3 classifier accepts known EmailCategory names', () => {
    const result = classifier.normalizeClassificationResult({
        categorySuggestion: 'account_refund',
        handlingStatusSuggestion: 'pending_verification',
        scenario: 'refund_request',
        riskLevel: 'high',
        confidence: 0.91,
    }, {
        categories: [{ name: 'account_refund', isActive: true }],
    });

    assert.equal(result.decision, 'classified');
    assert.equal(result.categorySuggestion, 'account_refund');
    assert.equal(result.handlingStatusSuggestion, 'pending_verification');
    assert.equal(result.riskLevel, 'high');
});

test('v3 classifier defaults to manual_required when no classifier client is configured', async () => {
    const result = await classifier.classifyEmail({ id: 1 }, {
        categories: [{ name: 'account_refund', isActive: true }],
    });

    assert.equal(result.decision, 'manual_required');
    assert.ok(result.reasonCodes.includes('classifier_not_configured'));
});

test('v3 rule engine sends high risk classifications to approval', () => {
    const result = ruleEngine.evaluateRules({
        classification: {
            decision: 'classified',
            categorySuggestion: 'account_refund',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'refund_request',
            riskLevel: 'high',
        },
    });

    assert.equal(result.decision, 'approval_required');
    assert.deepEqual(result.requiredApprovals, ['support_review']);
    assert.ok(result.reasonCodes.includes('high_risk_requires_review'));
});

test('v3 rule engine ignores non-published rules', () => {
    const result = ruleEngine.evaluateRules({
        classification: {
            decision: 'classified',
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'low',
        },
        publishedRuleVersions: [
            { id: 1, status: 'draft', actions: { action: 'draft', templateVersionId: 10 } },
        ],
        publishedTemplateVersions: [
            { id: 10, status: 'published' },
        ],
    });

    assert.equal(result.decision, 'manual_required');
    assert.ok(result.reasonCodes.includes('no_published_rule_matched'));
});

test('v3 rule engine does not draft without a published template', () => {
    const result = ruleEngine.evaluateRules({
        classification: {
            decision: 'classified',
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'low',
        },
        publishedRuleVersions: [
            {
                id: 2,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'draft', templateVersionId: 10 },
            },
        ],
        publishedTemplateVersions: [
            { id: 10, status: 'draft' },
        ],
    });

    assert.equal(result.decision, 'manual_required');
    assert.ok(result.reasonCodes.includes('published_template_missing'));
});

test('v3 rule engine returns draft for low risk published rule and template', () => {
    const result = ruleEngine.evaluateRules({
        classification: {
            decision: 'classified',
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'low',
        },
        publishedRuleVersions: [
            {
                id: 2,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'draft', templateVersionId: 10 },
            },
        ],
        publishedTemplateVersions: [
            { id: 10, status: 'published' },
        ],
    });

    assert.equal(result.decision, 'draft');
    assert.equal(result.selectedRuleVersionId, 2);
    assert.equal(result.selectedTemplateVersionId, 10);
});

test('v3 rule engine does not draft when a rule omits templateVersionId', () => {
    const result = ruleEngine.evaluateRules({
        classification: {
            decision: 'classified',
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'low',
        },
        publishedRuleVersions: [
            {
                id: 4,
                status: 'published',
                priority: 1,
                actions: { action: 'draft' },
            },
        ],
        publishedTemplateVersions: [
            { id: 10, status: 'published' },
        ],
    });

    assert.equal(result.decision, 'manual_required');
    assert.equal(result.selectedTemplateVersionId, null);
    assert.ok(result.reasonCodes.includes('published_template_missing'));
});

test('v3 rule engine validates approval template ids before adding them to payloads', () => {
    const result = ruleEngine.evaluateRules({
        classification: {
            decision: 'classified',
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'medium',
        },
        publishedRuleVersions: [
            {
                id: 5,
                status: 'published',
                priority: 1,
                actions: { action: 'approval_required', templateVersionId: 999 },
            },
        ],
        publishedTemplateVersions: [
            { id: 10, status: 'published' },
        ],
    });

    assert.equal(result.decision, 'approval_required');
    assert.equal(result.selectedTemplateVersionId, null);
    assert.ok(result.reasonCodes.includes('published_template_missing'));
});

test('v3 rule engine matches explicit false equals conditions', () => {
    const result = ruleEngine.evaluateRules({
        classification: {
            decision: 'classified',
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: false,
            riskLevel: 'low',
        },
        publishedRuleVersions: [
            {
                id: 3,
                status: 'published',
                priority: 1,
                conditions: {
                    scenario: { equals: false },
                },
                actions: { action: 'draft', templateVersionId: 10 },
            },
        ],
        publishedTemplateVersions: [
            { id: 10, status: 'published' },
        ],
    });

    assert.equal(result.decision, 'draft');
    assert.equal(result.selectedRuleVersionId, 3);
});

test('v3 rule engine matches explicit zero and empty-string equals conditions', () => {
    const zeroMatch = ruleEngine._internal.matchesCondition({ equals: 0 }, 0);
    const emptyMatch = ruleEngine._internal.matchesCondition({ equals: '' }, '');

    assert.equal(zeroMatch, true);
    assert.equal(emptyMatch, true);
});

test('v3 orchestrator returns phase C draft-only structured result when enabled', async () => {
    const result = await orchestrator.onIncomingEmailSaved({ id: 1, direction: 'incoming' }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'usage_general_help', isActive: true }],
        loadPublishedKnowledgeVersions: async () => [],
        classifierClient: async () => ({
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'low',
            confidence: 0.86,
        }),
        loadPublishedRuleVersions: async () => [
            {
                id: 2,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'draft', templateVersionId: 10 },
            },
        ],
        loadPublishedTemplateVersions: async () => [
            { id: 10, status: 'published' },
        ],
    });

    assert.equal(result.skipped, false);
    assert.equal(result.phase, 'C');
    assert.equal(result.draftOnly, true);
    assert.equal(result.decision, 'draft');
    assert.equal(result.action, 'draft');
    assert.equal(result.selectedRuleVersionId, 2);
    assert.equal(result.selectedTemplateVersionId, 10);
    assert.equal(result.auditPayload.decision, 'draft');
    assert.equal(result.approvalTaskPayload, null);
});

test('v3 audit builds approval payload without writing data', () => {
    const payload = audit.buildApprovalTaskPayload({
        phase: 'C',
        draftOnly: true,
        decision: 'approval_required',
        action: 'approval_required',
        requiredApprovals: ['support_review'],
        reasonCodes: ['high_risk_requires_review'],
        classification: { riskLevel: 'high' },
    });

    assert.equal(payload.taskType, 'support_review');
    assert.equal(payload.status, 'pending');
    assert.equal(payload.priority, 10);
    assert.equal(payload.decisionPayload.decision, 'approval_required');
});
