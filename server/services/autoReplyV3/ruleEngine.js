function normalizeStatus(value) {
    return String(value || '').trim().toLowerCase();
}

function normalizeComparable(value) {
    return String(value ?? '').trim().toLowerCase();
}

function isPublished(item) {
    return normalizeStatus(item?.status) === 'published';
}

function listIncludesOrEmpty(values, expected) {
    if (!Array.isArray(values) || values.length === 0) return true;
    return values.map(normalizeComparable).includes(normalizeComparable(expected));
}

function matchesCondition(condition, value) {
    if (!condition) return true;
    if (Array.isArray(condition)) return listIncludesOrEmpty(condition, value);
    if (Array.isArray(condition.names)) return listIncludesOrEmpty(condition.names, value);
    if (Array.isArray(condition.values)) return listIncludesOrEmpty(condition.values, value);
    if (condition.equals !== undefined) return normalizeComparable(condition.equals) === normalizeComparable(value);
    return true;
}

function matchesRule(ruleVersion, classification) {
    if (!isPublished(ruleVersion)) return false;
    if (!matchesCondition(ruleVersion.categoryCondition, classification.categorySuggestion)) return false;
    if (!matchesCondition(ruleVersion.handlingStatusCondition, classification.handlingStatusSuggestion)) return false;

    const conditions = ruleVersion.conditions || {};
    if (!matchesCondition(conditions.scenario, classification.scenario)) return false;
    if (!matchesCondition(conditions.riskLevel, classification.riskLevel)) return false;
    return true;
}

function findPublishedTemplate(templateVersions, templateVersionId) {
    if (templateVersionId === undefined || templateVersionId === null) return null;
    return (templateVersions || []).find(template => {
        if (!isPublished(template)) return false;
        return Number(template.id) === Number(templateVersionId);
    }) || null;
}

function manualRequired(reasonCodes, extra = {}) {
    return {
        decision: 'manual_required',
        action: 'manual_required',
        requiredApprovals: ['support_review'],
        selectedRuleVersionId: null,
        selectedTemplateVersionId: null,
        reasonCodes,
        ...extra,
    };
}

function evaluateRules(input = {}) {
    const classification = input.classification || {};
    const reasonCodes = [];

    if (classification.decision !== 'classified') {
        return manualRequired([...new Set([
            ...(classification.reasonCodes || []),
            'classification_not_accepted',
        ])]);
    }

    if (classification.riskLevel === 'high') {
        return {
            decision: 'approval_required',
            action: 'approval_required',
            requiredApprovals: ['support_review'],
            selectedRuleVersionId: null,
            selectedTemplateVersionId: null,
            reasonCodes: ['high_risk_requires_review'],
        };
    }

    const publishedRules = (input.publishedRuleVersions || [])
        .filter(rule => matchesRule(rule, classification))
        .sort((left, right) => (Number(left.priority) || 100) - (Number(right.priority) || 100));

    const selectedRule = publishedRules[0];
    if (!selectedRule) {
        return manualRequired(['no_published_rule_matched']);
    }

    const actions = selectedRule.actions || {};
    const action = String(actions.action || actions.decision || '').trim();

    if (action === 'auto_send') {
        const template = findPublishedTemplate(input.publishedTemplateVersions || [], actions.templateVersionId);
        if (input.autoSendPolicy && typeof input.autoSendPolicy.evaluateAutoSendEligibility === 'function') {
            const autoSendEligibility = input.autoSendPolicy.evaluateAutoSendEligibility({
                classification,
                scenario: classification.scenario,
                riskLevel: classification.riskLevel,
                ruleVersion: selectedRule,
                templateVersion: template,
                requiredApprovals: actions.requiredApprovals,
                evaluation: input.autoSendEvaluation,
                config: input.autoSendConfig,
            });

            if (autoSendEligibility.eligible) {
                return {
                    decision: 'auto_send_candidate',
                    action: 'auto_send_candidate',
                    requiredApprovals: [],
                    selectedRuleVersionId: selectedRule.id || null,
                    selectedTemplateVersionId: template?.id || null,
                    reasonCodes: autoSendEligibility.reasonCodes,
                    autoSendEligibility,
                };
            }

            return {
                decision: 'approval_required',
                action: 'approval_required',
                requiredApprovals: ['support_review'],
                selectedRuleVersionId: selectedRule.id || null,
                selectedTemplateVersionId: template?.id || null,
                reasonCodes: autoSendEligibility.reasonCodes,
                autoSendEligibility,
            };
        }

        return {
            decision: 'approval_required',
            action: 'approval_required',
            requiredApprovals: ['support_review'],
            selectedRuleVersionId: selectedRule.id || null,
            selectedTemplateVersionId: null,
            reasonCodes: ['auto_send_not_allowed_in_phase_c'],
        };
    }

    if (action === 'draft') {
        const template = findPublishedTemplate(input.publishedTemplateVersions || [], actions.templateVersionId);
        if (!template) {
            return manualRequired(['published_template_missing'], {
                selectedRuleVersionId: selectedRule.id || null,
            });
        }

        return {
            decision: 'draft',
            action: 'draft',
            requiredApprovals: [],
            selectedRuleVersionId: selectedRule.id || null,
            selectedTemplateVersionId: template.id || null,
            reasonCodes: reasonCodes.length > 0 ? reasonCodes : ['published_rule_matched'],
        };
    }

    if (action === 'approval_required') {
        const template = findPublishedTemplate(input.publishedTemplateVersions || [], actions.templateVersionId);
        const reasonCodes = ['rule_requires_approval'];
        if (actions.templateVersionId !== undefined && actions.templateVersionId !== null && !template) {
            reasonCodes.push('published_template_missing');
        }

        return {
            decision: 'approval_required',
            action: 'approval_required',
            requiredApprovals: Array.isArray(actions.requiredApprovals) ? actions.requiredApprovals : ['support_review'],
            selectedRuleVersionId: selectedRule.id || null,
            selectedTemplateVersionId: template?.id || null,
            reasonCodes,
        };
    }

    return manualRequired(['unsupported_rule_action'], {
        selectedRuleVersionId: selectedRule.id || null,
    });
}

module.exports = {
    evaluateRules,
    _internal: {
        findPublishedTemplate,
        isPublished,
        matchesCondition,
        matchesRule,
        normalizeComparable,
    },
};
