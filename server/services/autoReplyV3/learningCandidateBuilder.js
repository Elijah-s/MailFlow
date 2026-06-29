function createCandidateError(message, code) {
    const error = new Error(message);
    error.code = code;
    error.status = 400;
    return error;
}

function normalizeString(value) {
    return String(value || '').trim();
}

function normalizeIdList(values) {
    const list = Array.isArray(values) ? values : [values];
    return [...new Set(list.map(value => Number(value)).filter(Number.isInteger))];
}

function requireSourceEmailIds(sourceEmailIds) {
    const ids = normalizeIdList(sourceEmailIds);
    if (ids.length === 0) {
        throw createCandidateError('sourceEmailIds is required for learning candidates', 'SOURCE_EMAIL_IDS_REQUIRED');
    }
    return ids;
}

function requireFinalBody(finalBody) {
    const body = normalizeString(finalBody);
    if (!body) {
        throw createCandidateError('finalBody is required for learning candidates', 'FINAL_BODY_REQUIRED');
    }
    return body;
}

function buildBaseCandidate(input = {}, candidateType) {
    const sourceEmailIds = requireSourceEmailIds(input.sourceEmailIds);
    const finalBody = requireFinalBody(input.finalBody || input.content);

    return {
        sourceType: normalizeString(input.sourceType) || 'human_reply',
        sourceEmailIds,
        candidateType,
        product: normalizeString(input.product) || null,
        categorySuggestion: normalizeString(input.categorySuggestion || input.category) || null,
        handlingStatusSuggestion: normalizeString(input.handlingStatusSuggestion || input.handlingStatus) || null,
        scenario: normalizeString(input.scenario) || null,
        riskLevel: normalizeString(input.riskLevel) || 'medium',
        content: finalBody,
        contentZh: normalizeString(input.contentZh) || null,
        status: 'candidate',
        metadata: {
            sourceSubject: normalizeString(input.sourceSubject) || null,
            sourceQuestion: normalizeString(input.sourceQuestion) || null,
            originalBody: normalizeString(input.originalBody) || null,
            editSummary: normalizeString(input.editSummary) || null,
            ...(input.metadata || {}),
        },
    };
}

function buildKnowledgeCandidate(input = {}) {
    return buildBaseCandidate(input, 'knowledge');
}

function buildTemplateCandidate(input = {}) {
    const candidate = buildBaseCandidate(input, 'template');
    candidate.metadata = {
        ...candidate.metadata,
        templateKey: normalizeString(input.templateKey) || null,
        templateName: normalizeString(input.templateName) || null,
        variables: Array.isArray(input.variables) ? input.variables : [],
    };
    return candidate;
}

function buildCandidateFromFeedback(feedback = {}, context = {}) {
    const sourceEmailIds = context.sourceEmailIds || feedback.sourceEmailIds || feedback.emailId;
    const candidateType = normalizeString(context.candidateType || feedback.candidateType) || 'knowledge';
    const input = {
        sourceEmailIds,
        sourceType: context.sourceType || 'auto_reply_feedback',
        product: context.product,
        categorySuggestion: context.categorySuggestion,
        handlingStatusSuggestion: context.handlingStatusSuggestion,
        scenario: context.scenario,
        riskLevel: context.riskLevel,
        finalBody: feedback.finalBody,
        originalBody: feedback.originalBody,
        editSummary: feedback.editSummary,
        contentZh: context.contentZh,
        sourceSubject: context.sourceSubject,
        sourceQuestion: context.sourceQuestion,
        templateKey: context.templateKey,
        templateName: context.templateName,
        variables: context.variables,
        metadata: {
            feedbackType: feedback.feedbackType || null,
            actorId: feedback.actorId || null,
            draftReplyId: feedback.draftReplyId || null,
            runId: feedback.runId || null,
            ...(context.metadata || {}),
        },
    };

    if (candidateType === 'template') return buildTemplateCandidate(input);
    if (candidateType === 'knowledge') return buildKnowledgeCandidate(input);
    throw createCandidateError(`Unsupported candidateType: ${candidateType}`, 'UNSUPPORTED_CANDIDATE_TYPE');
}

module.exports = {
    buildCandidateFromFeedback,
    buildKnowledgeCandidate,
    buildTemplateCandidate,
    _internal: {
        createCandidateError,
        normalizeIdList,
        requireFinalBody,
        requireSourceEmailIds,
    },
};
