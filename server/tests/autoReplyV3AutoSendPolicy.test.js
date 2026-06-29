const test = require('node:test');
const assert = require('node:assert/strict');

const autoSendPolicy = require('../services/autoReplyV3/autoSendPolicy');
const ruleEngine = require('../services/autoReplyV3/ruleEngine');

function baseEligibilityInput(overrides = {}) {
    return {
        config: {
            enabled: true,
            scenarioWhitelist: ['how_to_use'],
        },
        classification: {
            scenario: 'how_to_use',
            riskLevel: 'low',
        },
        ruleVersion: { id: 1, status: 'published' },
        templateVersion: { id: 2, status: 'published' },
        evaluation: {
            sampleSize: 100,
            rejectionRate: 0.01,
            editRate: 0.05,
            precision: 0.99,
        },
        ...overrides,
    };
}

test('v3 auto-send policy rejects by default when disabled', () => {
    const result = autoSendPolicy.evaluateAutoSendEligibility(baseEligibilityInput({
        config: { enabled: false, scenarioWhitelist: ['how_to_use'] },
    }));

    assert.equal(result.eligible, false);
    assert.ok(result.reasonCodes.includes('auto_send_policy_disabled'));
});

test('v3 auto-send policy rejects non-low risk classifications', () => {
    const result = autoSendPolicy.evaluateAutoSendEligibility(baseEligibilityInput({
        classification: { scenario: 'how_to_use', riskLevel: 'medium' },
    }));

    assert.equal(result.eligible, false);
    assert.ok(result.reasonCodes.includes('auto_send_requires_low_risk'));
});

test('v3 auto-send policy rejects forbidden scenarios', () => {
    for (const scenario of ['refund_request', 'chargeback_warning', 'legal_notice', 'copyright_question', 'privacy_delete', 'account_security']) {
        const result = autoSendPolicy.evaluateAutoSendEligibility(baseEligibilityInput({
            classification: { scenario, riskLevel: 'low' },
            config: { enabled: true, scenarioWhitelist: [scenario] },
        }));

        assert.equal(result.eligible, false);
        assert.ok(result.reasonCodes.includes('auto_send_forbidden_scenario'));
    }
});

test('v3 auto-send policy rejects weak evaluation metrics', () => {
    const cases = [
        [{ sampleSize: 10, rejectionRate: 0, editRate: 0, precision: 1 }, 'auto_send_sample_size_too_small'],
        [{ sampleSize: 100, rejectionRate: 0.03, editRate: 0, precision: 1 }, 'auto_send_rejection_rate_too_high'],
        [{ sampleSize: 100, rejectionRate: 0, editRate: 0.2, precision: 1 }, 'auto_send_edit_rate_too_high'],
        [{ sampleSize: 100, rejectionRate: 0, editRate: 0, precision: 0.9 }, 'auto_send_precision_too_low'],
    ];

    for (const [evaluation, reasonCode] of cases) {
        const result = autoSendPolicy.evaluateAutoSendEligibility(baseEligibilityInput({ evaluation }));
        assert.equal(result.eligible, false);
        assert.ok(result.reasonCodes.includes(reasonCode));
    }
});

test('v3 auto-send policy allows whitelisted low-risk scenario with strong evaluation', () => {
    const result = autoSendPolicy.evaluateAutoSendEligibility(baseEligibilityInput());

    assert.equal(result.eligible, true);
    assert.equal(result.decision, 'auto_send_candidate');
    assert.ok(result.reasonCodes.includes('auto_send_whitelist_candidate'));
});

test('v3 rule engine keeps auto_send behind approval when no policy is supplied', () => {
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
                id: 10,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'auto_send', templateVersionId: 20 },
            },
        ],
        publishedTemplateVersions: [
            { id: 20, status: 'published' },
        ],
    });

    assert.equal(result.decision, 'approval_required');
    assert.ok(result.reasonCodes.includes('auto_send_not_allowed_in_phase_c'));
});

test('v3 rule engine returns auto_send_candidate only when policy passes', () => {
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
                id: 10,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'auto_send', templateVersionId: 20 },
            },
        ],
        publishedTemplateVersions: [
            { id: 20, status: 'published' },
        ],
        autoSendPolicy,
        autoSendConfig: {
            enabled: true,
            scenarioWhitelist: ['how_to_use'],
        },
        autoSendEvaluation: {
            sampleSize: 100,
            rejectionRate: 0,
            editRate: 0.02,
            precision: 0.99,
        },
    });

    assert.equal(result.decision, 'auto_send_candidate');
    assert.equal(result.action, 'auto_send_candidate');
    assert.deepEqual(result.requiredApprovals, []);
});

test('v3 rule engine does not propagate missing auto_send template ids into approval payloads', () => {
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
                id: 11,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'auto_send', templateVersionId: 999 },
            },
        ],
        publishedTemplateVersions: [
            { id: 20, status: 'published' },
        ],
        autoSendPolicy,
        autoSendConfig: {
            enabled: true,
            scenarioWhitelist: ['how_to_use'],
        },
        autoSendEvaluation: {
            sampleSize: 100,
            rejectionRate: 0,
            editRate: 0.02,
            precision: 0.99,
        },
    });

    assert.equal(result.decision, 'approval_required');
    assert.equal(result.selectedTemplateVersionId, null);
    assert.ok(result.reasonCodes.includes('auto_send_requires_published_template'));
});

test('v3 rule engine does not auto-send when a rule omits templateVersionId', () => {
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
                id: 12,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'auto_send' },
            },
        ],
        publishedTemplateVersions: [
            { id: 20, status: 'published' },
        ],
        autoSendPolicy,
        autoSendConfig: {
            enabled: true,
            scenarioWhitelist: ['how_to_use'],
        },
        autoSendEvaluation: {
            sampleSize: 100,
            rejectionRate: 0,
            editRate: 0.02,
            precision: 0.99,
        },
    });

    assert.equal(result.decision, 'approval_required');
    assert.equal(result.selectedTemplateVersionId, null);
    assert.ok(result.reasonCodes.includes('auto_send_requires_published_template'));
});
