function createCandidateWorkflowError(message, code, status = 400) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    return error;
}

function normalizeStatus(value) {
    return String(value || '').trim().toLowerCase();
}

function requireActor(actorId) {
    if (actorId === undefined || actorId === null || actorId === '') {
        throw createCandidateWorkflowError('actorId is required for candidate workflow', 'ACTOR_REQUIRED');
    }
}

function requireReviewed(candidate) {
    if (normalizeStatus(candidate?.status) !== 'reviewed') {
        throw createCandidateWorkflowError('Only reviewed candidates can be converted to publish input', 'CANDIDATE_NOT_REVIEWED');
    }
}

async function updateRecord(record, values, options = {}) {
    if (!record || typeof record.update !== 'function') {
        throw createCandidateWorkflowError('candidate.update is required', 'INVALID_CANDIDATE_RECORD');
    }
    return record.update(values, options.transaction ? { transaction: options.transaction } : undefined);
}

async function reviewCandidate(candidate, options = {}) {
    requireActor(options.actorId);
    const nextStatus = normalizeStatus(options.status || 'reviewed');
    if (!['reviewed', 'rejected'].includes(nextStatus)) {
        throw createCandidateWorkflowError('Candidate review status must be reviewed or rejected', 'INVALID_REVIEW_STATUS');
    }
    if (normalizeStatus(candidate?.status) !== 'candidate') {
        throw createCandidateWorkflowError('Only candidate status can be reviewed', 'INVALID_CANDIDATE_STATUS');
    }

    return updateRecord(candidate, {
        status: nextStatus,
        reviewedBy: options.actorId,
        reviewedAt: options.now || new Date(),
        metadata: {
            ...(candidate.metadata || {}),
            reviewNotes: options.reviewNotes || null,
        },
    }, options);
}

function buildKnowledgeVersionInput(candidate, options = {}) {
    requireReviewed(candidate);
    if (candidate.candidateType !== 'knowledge') {
        throw createCandidateWorkflowError('Only knowledge candidates can build knowledge version input', 'INVALID_KNOWLEDGE_CANDIDATE_TYPE');
    }

    return {
        version: options.version || `candidate-${candidate.id || Date.now()}`,
        product: candidate.product || null,
        sourceType: 'learning_candidate',
        title: options.title || candidate.metadata?.sourceSubject || candidate.scenario || 'AutoReply knowledge candidate',
        content: candidate.content,
        contentZh: candidate.contentZh || null,
        categoryCondition: candidate.categorySuggestion ? { names: [candidate.categorySuggestion] } : null,
        scenario: candidate.scenario || null,
        riskLevel: candidate.riskLevel || 'medium',
        status: 'draft',
        sourceRefs: [
            {
                type: 'auto_reply_knowledge_candidate',
                id: candidate.id || null,
                sourceEmailIds: candidate.sourceEmailIds || [],
            },
        ],
        metadata: {
            ...(options.metadata || {}),
            candidateId: candidate.id || null,
        },
    };
}

function buildTemplateInput(candidate, options = {}) {
    requireReviewed(candidate);
    if (candidate.candidateType !== 'template') {
        throw createCandidateWorkflowError('Only template candidates can build template input', 'INVALID_TEMPLATE_CANDIDATE_TYPE');
    }

    const templateKey = options.templateKey || candidate.metadata?.templateKey;
    if (!templateKey) {
        throw createCandidateWorkflowError('templateKey is required for template candidate publish input', 'TEMPLATE_KEY_REQUIRED');
    }

    return {
        template: {
            key: templateKey,
            name: options.templateName || candidate.metadata?.templateName || templateKey,
            product: candidate.product || null,
            scenario: candidate.scenario || null,
            riskLevel: candidate.riskLevel || 'medium',
            status: 'draft',
            metadata: {
                ...(options.metadata || {}),
                candidateId: candidate.id || null,
            },
        },
        version: {
            version: options.version || 1,
            language: options.language || 'en',
            subject: options.subject || null,
            body: candidate.content,
            bodyZh: candidate.contentZh || null,
            variables: candidate.metadata?.variables || [],
            status: 'draft',
            metadata: {
                candidateId: candidate.id || null,
            },
        },
    };
}

async function markCandidatePublished(candidate, publishedRef, options = {}) {
    requireActor(options.actorId);
    requireReviewed(candidate);
    if (!publishedRef || typeof publishedRef !== 'object') {
        throw createCandidateWorkflowError('publishedRef is required', 'PUBLISHED_REF_REQUIRED');
    }

    return updateRecord(candidate, {
        status: 'published',
        publishedBy: options.actorId,
        publishedAt: options.now || new Date(),
        publishedRef,
    }, options);
}

module.exports = {
    buildKnowledgeVersionInput,
    buildTemplateInput,
    markCandidatePublished,
    reviewCandidate,
    _internal: {
        createCandidateWorkflowError,
        normalizeStatus,
        requireActor,
        requireReviewed,
    },
};
