const DEFAULT_THRESHOLDS = Object.freeze({
    minSampleSize: 50,
    maxRejectionRate: 0.02,
    maxEditRate: 0.1,
    minPrecision: 0.98,
});

const FORBIDDEN_SCENARIO_PATTERNS = Object.freeze([
    /refund/i,
    /chargeback/i,
    /dispute/i,
    /legal/i,
    /copyright/i,
    /privacy/i,
    /account[_-]?security/i,
]);

function normalizeScenario(value) {
    return String(value || '').trim();
}

function normalizeRisk(value) {
    return String(value || '').trim().toLowerCase() || 'unknown';
}

function deny(reasonCodes, extra = {}) {
    return {
        eligible: false,
        decision: 'approval_required',
        action: 'approval_required',
        reasonCodes,
        ...extra,
    };
}

function allow(reasonCodes, extra = {}) {
    return {
        eligible: true,
        decision: 'auto_send_candidate',
        action: 'auto_send_candidate',
        reasonCodes,
        ...extra,
    };
}

function isForbiddenScenario(scenario) {
    const normalized = normalizeScenario(scenario);
    if (!normalized) return false;
    return FORBIDDEN_SCENARIO_PATTERNS.some(pattern => pattern.test(normalized));
}

function isWhitelistedScenario(scenario, whitelist = []) {
    if (!Array.isArray(whitelist) || whitelist.length === 0) return false;
    const normalized = normalizeScenario(scenario).toLowerCase();
    return whitelist.map(item => normalizeScenario(item).toLowerCase()).includes(normalized);
}

function evaluateAutoSendEligibility(input = {}) {
    const config = input.config || {};
    if (config.enabled !== true) {
        return deny(['auto_send_policy_disabled']);
    }

    const classification = input.classification || {};
    const scenario = classification.scenario || input.scenario;
    if (normalizeRisk(classification.riskLevel || input.riskLevel) !== 'low') {
        return deny(['auto_send_requires_low_risk']);
    }

    if (isForbiddenScenario(scenario)) {
        return deny(['auto_send_forbidden_scenario']);
    }

    if (Array.isArray(input.requiredApprovals) && input.requiredApprovals.length > 0) {
        return deny(['auto_send_requires_no_approvals']);
    }

    if (!input.templateVersion || String(input.templateVersion.status || '').toLowerCase() !== 'published') {
        return deny(['auto_send_requires_published_template']);
    }

    if (!input.ruleVersion || String(input.ruleVersion.status || '').toLowerCase() !== 'published') {
        return deny(['auto_send_requires_published_rule']);
    }

    if (!isWhitelistedScenario(scenario, config.scenarioWhitelist || [])) {
        return deny(['auto_send_scenario_not_whitelisted']);
    }

    const thresholds = { ...DEFAULT_THRESHOLDS, ...(config.thresholds || {}) };
    const evaluation = input.evaluation || {};
    if ((Number(evaluation.sampleSize) || 0) < thresholds.minSampleSize) {
        return deny(['auto_send_sample_size_too_small']);
    }
    if ((Number(evaluation.rejectionRate) || 0) > thresholds.maxRejectionRate) {
        return deny(['auto_send_rejection_rate_too_high']);
    }
    if ((Number(evaluation.editRate) || 0) > thresholds.maxEditRate) {
        return deny(['auto_send_edit_rate_too_high']);
    }
    if ((Number(evaluation.precision) || 0) < thresholds.minPrecision) {
        return deny(['auto_send_precision_too_low']);
    }

    return allow(['auto_send_whitelist_candidate'], {
        thresholds,
        evaluation,
    });
}

module.exports = {
    DEFAULT_THRESHOLDS,
    FORBIDDEN_SCENARIO_PATTERNS,
    evaluateAutoSendEligibility,
    isForbiddenScenario,
    isWhitelistedScenario,
};
