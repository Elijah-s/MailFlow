function buildDecisionAuditPayload(result = {}) {
    return {
        phase: result.phase || 'C',
        draftOnly: result.draftOnly !== false,
        classification: result.classification || null,
        decision: result.decision || 'manual_required',
        action: result.action || 'manual_required',
        requiredApprovals: result.requiredApprovals || [],
        reasonCodes: result.reasonCodes || [],
        selectedRuleVersionId: result.selectedRuleVersionId || null,
        selectedTemplateVersionId: result.selectedTemplateVersionId || null,
        selectedKnowledgeVersionId: result.selectedKnowledgeVersionId || null,
        knowledgeRefs: result.knowledgeRefs || [],
        requiresEditBeforeSend: result.requiresEditBeforeSend === true,
        createdAt: new Date().toISOString(),
    };
}

function buildApprovalTaskPayload(result = {}) {
    if (!Array.isArray(result.requiredApprovals) || result.requiredApprovals.length === 0) {
        return null;
    }

    return {
        taskType: result.requiredApprovals[0],
        status: 'pending',
        priority: result.classification?.riskLevel === 'high' ? 10 : 100,
        decisionPayload: buildDecisionAuditPayload(result),
        ruleVersionId: result.selectedRuleVersionId || null,
        templateVersionId: result.selectedTemplateVersionId || null,
        knowledgeVersionId: result.selectedKnowledgeVersionId || null,
        metadata: {
            reasonCodes: result.reasonCodes || [],
            knowledgeRefs: result.knowledgeRefs || [],
            requiresEditBeforeSend: result.requiresEditBeforeSend === true,
        },
    };
}

module.exports = {
    buildDecisionAuditPayload,
    buildApprovalTaskPayload,
};
