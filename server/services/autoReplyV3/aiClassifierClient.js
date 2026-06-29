const { assertSafeHttpUrl, getSafeAllowLoopback } = require('../../utils/ssrfGuard');

const CLASSIFIER_VERSION = 'auto-reply-v3-openai-compatible-2026-06-03';
const DEFAULT_TIMEOUT_MS = 45_000;

function buildManualRequired(reasonCode, extra = {}) {
    return {
        categorySuggestion: null,
        handlingStatusSuggestion: null,
        scenario: null,
        riskLevel: 'unknown',
        confidence: null,
        reasonCodes: [reasonCode],
        classifierVersion: CLASSIFIER_VERSION,
        ...extra,
    };
}

function isBlankAssignment(assignment = {}) {
    return !assignment.providerId && !assignment.model;
}

function resolveAssignment(config = {}) {
    const autoReplyV3 = config.featureAssignment?.autoReplyV3 || {};
    if (!isBlankAssignment(autoReplyV3)) {
        return { assignment: autoReplyV3, source: 'autoReplyV3' };
    }

    const legacyDraftReply = config.featureAssignment?.draftReply || {};
    if (!isBlankAssignment(legacyDraftReply)) {
        return { assignment: legacyDraftReply, source: 'draftReply_fallback' };
    }

    return { assignment: null, source: 'none' };
}

function isMaskedApiKey(value) {
    return String(value || '').trim().startsWith('***');
}

function selectProvider(config = {}, assignment = {}) {
    const provider = (config.providers || []).find(item => item.id === assignment.providerId);
    if (!provider) return { error: 'classifier_provider_not_found' };
    if (provider.isActive === false) return { error: 'classifier_provider_disabled' };
    if (!provider.apiKey || isMaskedApiKey(provider.apiKey)) return { error: 'classifier_api_key_unavailable' };
    if (!assignment.model) return { error: 'classifier_model_not_configured' };
    if (!provider.baseUrl) return { error: 'classifier_base_url_not_configured' };
    return { provider };
}

function extractEmailText(email = {}) {
    return [
        `Subject: ${email.subject || ''}`,
        `From: ${email.fromName || email.from || ''}`,
        `Preview: ${email.preview || ''}`,
        email.body || email.text || email.htmlBody || '',
    ].filter(Boolean).join('\n\n').slice(0, 12_000);
}

function buildCategoryList(categories = []) {
    return categories
        .map(item => typeof item === 'string' ? item : item?.name)
        .map(item => String(item || '').trim())
        .filter(Boolean);
}

function buildPrompt(email, options = {}) {
    const categories = buildCategoryList(options.categories || []);
    const handlingStatuses = options.allowedHandlingStatuses || [];
    return [
        'You classify customer support emails for AutoReply v3.',
        'Return strict JSON only. Do not include markdown.',
        'Schema: {"categorySuggestion": string|null, "handlingStatusSuggestion": string|null, "scenario": string|null, "riskLevel": "low"|"medium"|"high"|"unknown", "confidence": number|null, "reasonCodes": string[], "evidence": array}.',
        `Allowed categories: ${categories.join(', ') || '(none configured)'}.`,
        `Allowed handling statuses: ${handlingStatuses.join(', ') || '(none configured)'}.`,
        'Use high risk for refund threats, dispute/chargeback threats, legal threats, account/security issues, or uncertain cases.',
        '',
        extractEmailText(email),
    ].join('\n');
}

function extractJsonObject(text) {
    const raw = String(text || '').trim();
    if (!raw) throw new Error('empty classifier response');
    try {
        return JSON.parse(raw);
    } catch {
        const match = raw.match(/\{[\s\S]*\}/);
        if (!match) throw new Error('classifier response is not JSON');
        return JSON.parse(match[0]);
    }
}

function extractAssistantText(payload = {}) {
    return payload.choices?.[0]?.message?.content || payload.choices?.[0]?.text || '';
}

async function classify(email, options = {}) {
    const aiRoutes = options.aiRoutes || require('../../routes/ai');
    const getAiConfig = options.getAiConfig || aiRoutes.getAiConfig;
    const buildChatCompletionsEndpoint = options.buildChatCompletionsEndpoint || aiRoutes.buildChatCompletionsEndpoint;
    const fetchWithTimeout = options.fetchWithTimeout || aiRoutes.fetchWithTimeout;
    const validateSafeHttpUrl = options.assertSafeHttpUrl || assertSafeHttpUrl;
    const config = options.aiConfig || (typeof getAiConfig === 'function' ? getAiConfig() : {});
    const { assignment, source } = resolveAssignment(config);

    if (!assignment) {
        return buildManualRequired('classifier_not_configured', { assignmentSource: source });
    }

    const { provider, error } = selectProvider(config, assignment);
    if (error) {
        return buildManualRequired(error, {
            providerId: assignment.providerId || null,
            model: assignment.model || null,
            assignmentSource: source,
        });
    }

    let endpoint;
    try {
        endpoint = buildChatCompletionsEndpoint(provider.baseUrl);
        await validateSafeHttpUrl(endpoint, {
            allowLoopback: getSafeAllowLoopback(),
        });
    } catch (error) {
        return buildManualRequired('classifier_unsafe_provider_url', {
            providerId: provider.id,
            model: assignment.model,
            assignmentSource: source,
            error: error.message,
        });
    }

    try {
        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${provider.apiKey}`,
            },
            body: JSON.stringify({
                model: assignment.model,
                messages: [
                    { role: 'system', content: 'Return only valid JSON for the requested classification schema.' },
                    { role: 'user', content: buildPrompt(email, options) },
                ],
                temperature: 0.1,
                response_format: { type: 'json_object' },
            }),
        }, Number(provider.timeoutMs || DEFAULT_TIMEOUT_MS));

        if (!response.ok) {
            return buildManualRequired('classifier_http_error', {
                providerId: provider.id,
                model: assignment.model,
                assignmentSource: source,
                status: response.status,
            });
        }

        const payload = await response.json();
        const parsed = extractJsonObject(extractAssistantText(payload));
        return {
            ...parsed,
            providerId: provider.id,
            model: assignment.model,
            classifierVersion: CLASSIFIER_VERSION,
            assignmentSource: source,
            usage: payload.usage || null,
        };
    } catch (error) {
        const reasonCode = error instanceof SyntaxError || /json/i.test(error.message || '')
            ? 'classifier_invalid_json'
            : 'classifier_request_failed';
        return buildManualRequired(reasonCode, {
            providerId: provider.id,
            model: assignment.model,
            assignmentSource: source,
            error: error.message,
        });
    }
}

module.exports = {
    CLASSIFIER_VERSION,
    classify,
    _internal: {
        buildManualRequired,
        buildPrompt,
        extractJsonObject,
        resolveAssignment,
        selectProvider,
    },
};
