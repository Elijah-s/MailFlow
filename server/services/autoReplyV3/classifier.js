const DEFAULT_HANDLING_STATUSES = Object.freeze([
    'replied_closed',
    'replied_followup',
    'pending_verification',
    'on_hold',
]);

function normalizeCategoryName(value) {
    return String(value || '').trim().toLowerCase();
}

function buildAllowedCategorySet(categories = [], options = {}) {
    const includeInactive = options.includeInactive === true;
    const names = categories
        .filter(item => includeInactive || item?.isActive !== false)
        .map(item => normalizeCategoryName(typeof item === 'string' ? item : item?.name))
        .filter(Boolean);

    return new Set(names);
}

function normalizeRiskLevel(value) {
    const riskLevel = String(value || '').trim().toLowerCase();
    if (['low', 'medium', 'high', 'unknown'].includes(riskLevel)) return riskLevel;
    return 'unknown';
}

function normalizeConfidence(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    return Math.min(Math.max(number, 0), 1);
}

function normalizeHandlingStatus(value, allowedHandlingStatuses = DEFAULT_HANDLING_STATUSES) {
    const normalized = String(value || '').trim();
    if (!normalized) return null;
    return allowedHandlingStatuses.includes(normalized) ? normalized : null;
}

function normalizeReasonCodes(values) {
    const list = Array.isArray(values) ? values : [];
    return list.map(item => String(item || '').trim()).filter(Boolean);
}

function normalizeClassificationResult(raw = {}, options = {}) {
    const allowedCategories = options.allowedCategories || buildAllowedCategorySet(options.categories || []);
    const reasonCodes = normalizeReasonCodes(raw.reasonCodes || raw.reasons);
    const categorySuggestion = normalizeCategoryName(raw.categorySuggestion || raw.category);
    const handlingStatusSuggestion = normalizeHandlingStatus(
        raw.handlingStatusSuggestion || raw.handlingStatus,
        options.allowedHandlingStatuses || DEFAULT_HANDLING_STATUSES,
    );

    if (!categorySuggestion) {
        return {
            decision: 'manual_required',
            categorySuggestion: null,
            handlingStatusSuggestion,
            scenario: String(raw.scenario || '').trim() || null,
            riskLevel: normalizeRiskLevel(raw.riskLevel),
            confidence: normalizeConfidence(raw.confidence),
            reasonCodes: [...reasonCodes, 'missing_category'],
            providerId: raw.providerId || null,
            model: raw.model || null,
            classifierVersion: raw.classifierVersion || null,
            evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
            usage: raw.usage || null,
            raw,
        };
    }

    if (!allowedCategories.has(categorySuggestion)) {
        return {
            decision: 'manual_required',
            categorySuggestion,
            handlingStatusSuggestion,
            scenario: String(raw.scenario || '').trim() || null,
            riskLevel: normalizeRiskLevel(raw.riskLevel),
            confidence: normalizeConfidence(raw.confidence),
            reasonCodes: [...reasonCodes, 'unknown_category'],
            providerId: raw.providerId || null,
            model: raw.model || null,
            classifierVersion: raw.classifierVersion || null,
            evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
            usage: raw.usage || null,
            raw,
        };
    }

    if (!handlingStatusSuggestion) {
        return {
            decision: 'manual_required',
            categorySuggestion,
            handlingStatusSuggestion: null,
            scenario: String(raw.scenario || '').trim() || null,
            riskLevel: normalizeRiskLevel(raw.riskLevel),
            confidence: normalizeConfidence(raw.confidence),
            reasonCodes: [...reasonCodes, 'missing_or_unknown_handling_status'],
            providerId: raw.providerId || null,
            model: raw.model || null,
            classifierVersion: raw.classifierVersion || null,
            evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
            usage: raw.usage || null,
            raw,
        };
    }

    return {
        decision: 'classified',
        categorySuggestion,
        handlingStatusSuggestion,
        scenario: String(raw.scenario || '').trim() || null,
        riskLevel: normalizeRiskLevel(raw.riskLevel),
        confidence: normalizeConfidence(raw.confidence),
        reasonCodes,
        providerId: raw.providerId || null,
        model: raw.model || null,
        classifierVersion: raw.classifierVersion || null,
        evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
        usage: raw.usage || null,
        raw,
    };
}

async function classifyEmail(email, options = {}) {
    const allowedCategories = options.allowedCategories || buildAllowedCategorySet(options.categories || []);
    const classifierClient = options.classifierClient;

    if (!classifierClient) {
        return normalizeClassificationResult({
            categorySuggestion: null,
            handlingStatusSuggestion: null,
            scenario: null,
            riskLevel: 'unknown',
            confidence: null,
            reasonCodes: ['classifier_not_configured'],
        }, {
            allowedCategories,
            allowedHandlingStatuses: options.allowedHandlingStatuses,
        });
    }

    const raw = typeof classifierClient === 'function'
        ? await classifierClient(email, options)
        : await classifierClient.classify(email, options);

    return normalizeClassificationResult(raw, {
        allowedCategories,
        allowedHandlingStatuses: options.allowedHandlingStatuses,
    });
}

module.exports = {
    DEFAULT_HANDLING_STATUSES,
    normalizeCategoryName,
    buildAllowedCategorySet,
    normalizeClassificationResult,
    classifyEmail,
    _internal: {
        normalizeConfidence,
        normalizeHandlingStatus,
        normalizeRiskLevel,
    },
};
