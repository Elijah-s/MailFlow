const express = require('express');
const router = express.Router();
const {
    authMiddleware,
} = require('../../middleware/auth');
const {
    requirePermission,
    PERMISSIONS,
    hasPermission,
} = require('../../middleware/permissions');
const {
    assertSafeHttpUrl,
    getSafeAllowLoopback,
} = require('../../utils/ssrfGuard');
const {
    getAiConfig, saveConfig, normalizeConfig, withStoredCustomPrompts, mergeStoredConfig,
} = require('../../services/aiConfigStore');
const { resolveBaseUrl, buildChatCompletionsEndpoint } = require('../../services/smartPolishService');
const { fetchWithTimeout } = require('./shared');

function buildModelsEndpoint(baseUrl) {
    const input = resolveBaseUrl(String(baseUrl || '').trim());
    if (!input) return input;

    // If baseUrl is already a chat/completions endpoint, switch to models.
    if (/\/chat\/completions\/?$/i.test(input)) {
        return input.replace(/\/chat\/completions\/?$/i, '/models').replace(/\/+$/, '');
    }

    // If baseUrl already ends with /models, normalize and return.
    if (/\/models\/?$/i.test(input)) {
        return input.replace(/\/+$/, '');
    }

    try {
        const parsed = new URL(input);
        const pathnameRaw = parsed.pathname || '/';
        const pathname = pathnameRaw.replace(/\/+$/, '') || '/';
        const hasV1Segment = /(^|\/)v1(\/|$)/.test(pathname);

        const endpointPath = (() => {
            if (pathname === '/' || pathname === '') {
                return hasV1Segment ? '/models' : '/v1/models';
            }
            return hasV1Segment
                ? `${pathname}/models`
                : `${pathname}/v1/models`;
        })();

        return `${parsed.origin}${endpointPath}`;
    } catch {
        const normalized = input.replace(/\/+$/, '');
        if (normalized.endsWith('/v1')) return `${normalized}/models`;
        return `${normalized}/v1/models`;
    }
}

router.get('/ai/models', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), (req, res) => {
    // Return only necessary info: provider id, name, and models list
    const config = getAiConfig();
    const [preferred] = require('../../services/workloadScheduler').resolveAnalyticsCandidates(config);
    const availableModels = config.providers
        .filter(p => p.isActive !== false && p.apiKey)
        .map(p => ({
            id: p.id,
            name: p.name,
            models: p.models || [],
            ...(preferred?.provider.id === p.id ? { analysisDefault: preferred.model } : {})
        }));

    res.json(availableModels);
});

// Get AI configuration (超级管理员 + 支持组 + 运营组[只读])
router.get('/ai-config', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_VIEW), (req, res) => {
    const aiConfig = getAiConfig();
    const canManage = hasPermission(req.user, PERMISSIONS.AI_CONFIG_MANAGE);

    // Mask API keys and BaseURLs for view-only users, and omit per-account analytics customPrompts
    // (analytics custom prompts are governed by mailbox scope via /api/analytics/custom-prompt).
    const restConfig = { ...aiConfig };
    delete restConfig.customPrompts;
    const maskedConfig = {
        ...restConfig,
        providers: aiConfig.providers.map(p => ({
            ...p,
            apiKey: canManage
                ? (p.apiKey ? '***' + p.apiKey.slice(-4) : '')
                : (p.apiKey ? '***' : ''),
            baseUrl: canManage ? p.baseUrl : '***',
        })),
    };
    res.json(maskedConfig);
});

// Save AI configuration (超级管理员 + 支持组)
router.post('/ai-config', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), async (req, res) => {
    try {
        const { providers, targetLanguage, featureAssignment } = req.body;

        // Validate provider baseUrls against SSRF before saving
        if (providers && Array.isArray(providers)) {
            const allowLoopback = getSafeAllowLoopback();
            for (const newProvider of providers) {
                const candidateUrl = typeof newProvider?.baseUrl === 'string' ? newProvider.baseUrl.trim() : '';
                if (!candidateUrl || candidateUrl === '***') continue;
                try {
                    await assertSafeHttpUrl(resolveBaseUrl(candidateUrl), { allowLoopback });
                } catch (err) {
                    return res.status(400).json({ error: `无效或不允许的 AI 服务地址: ${err.message}` });
                }
            }
        }

        const aiConfig = { ...getAiConfig() };
        if (Array.isArray(providers)) {
            aiConfig.providers = providers.map(newProvider => {
                // Find existing provider to preserve API key if it's masked
                const existing = aiConfig.providers.find(p => p.id === newProvider.id);

                return {
                    ...newProvider,
                    baseUrl: newProvider.baseUrl && newProvider.baseUrl !== '***'
                        ? newProvider.baseUrl
                        : existing?.baseUrl || '',
                    apiKey: newProvider.apiKey && !newProvider.apiKey.startsWith('***')
                        ? newProvider.apiKey
                        : existing?.apiKey || '',
                };
            });
        }

        if (targetLanguage) {
            aiConfig.targetLanguage = targetLanguage;
        }

        // Update feature assignment
        if (featureAssignment) {
            aiConfig.featureAssignment = {
                ...aiConfig.featureAssignment,
                ...featureAssignment
            };
        }

        // Persist to file
        if (!await require('../../services/sharedState').locked('config',()=>saveConfig(aiConfig))) {
            return res.status(500).json({ error: 'Failed to save configuration to file' });
        }

        console.log('[AI Config] Configuration updated:', {
            providerCount: aiConfig.providers.length,
            featureAssignment: getAiConfig().featureAssignment,
        });

        res.json({ success: true });
    } catch (error) {
        console.error('[AI Config] Save error:', error);
        res.status(500).json({ error: 'Failed to save configuration' });
    }
});

// Test provider connection (超级管理员 + 支持组)
router.post('/test-provider', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), async (req, res) => {
    try {
        const allowLoopback = getSafeAllowLoopback();
        const { providerId, baseUrl, apiKey, model } = req.body;

        // Get provider info - prioritize using stored config if providerId is provided
        let testBaseUrl = baseUrl;
        let testApiKey = apiKey;
        let testModel = model;

        // If providerId is provided, ALWAYS use the stored credentials from config
        // This ensures we test with the real API key, not the masked version
        if (providerId) {
            const provider = getAiConfig().providers.find(p => p.id === providerId);
            if (!provider) {
                return res.status(404).json({
                    success: false,
                    error: '未找到该服务商配置'
                });
            }
            // Use stored credentials (these are the real, unmasked values)
            testBaseUrl = resolveBaseUrl(provider.baseUrl);
            testApiKey = provider.apiKey;
            testModel = provider.models?.[0] || model;

            console.log(`[Test Provider] Using stored config for provider: ${provider.name}`);
        } else {
            // Removed isProduction check
            // If no providerId, use the credentials from request body
            // This is for testing before saving
            console.log('[Test Provider] Using credentials from request body');
        }

        if (!testBaseUrl || !testApiKey) {
            return res.status(400).json({
                success: false,
                error: '缺少必要的连接参数（Base URL 和 API Key）'
            });
        }

        // Check if apiKey looks masked
        if (testApiKey.startsWith('***')) {
            return res.status(400).json({
                success: false,
                error: 'API Key 似乎被掩码了，请重新配置或联系管理员',
            });
        }

        const endpoint = buildChatCompletionsEndpoint(testBaseUrl);

        try {
            await assertSafeHttpUrl(endpoint, { allowLoopback });
        } catch (e) {
            return res.status(400).json({
                success: false,
                error: '目标地址不被允许',
                details: e.message,
            });
        }

        console.log(`[Test Provider] Testing connection to: ${endpoint}`);

        // Prefer `/models` connectivity check (fast, no inference)
        const modelsEndpoint = buildModelsEndpoint(testBaseUrl);
        try {
            await assertSafeHttpUrl(modelsEndpoint, { allowLoopback });
        } catch (e) {
            return res.status(400).json({
                success: false,
                error: '目标地址不被允许',
                details: e.message,
            });
        }

        const modelsStart = Date.now();
        const modelsResponse = await fetchWithTimeout(modelsEndpoint, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${testApiKey}`,
            },
        }, 8000);
        const modelsResponseTime = Date.now() - modelsStart;

        if (modelsResponse.ok) {
            let modelCount = null;
            try {
                const payload = await modelsResponse.json();
                if (Array.isArray(payload?.data)) modelCount = payload.data.length;
            } catch {
                // ignore JSON parse error; a 200 is good enough to prove connectivity
            }

            console.log(`[Test Provider] Connection successful via /models. Response time: ${modelsResponseTime}ms`);
            return res.json({
                success: true,
                message: '连接成功（models）',
                responseTime: modelsResponseTime,
                modelUsed: testModel || null,
                modelCount,
            });
        }

        // Fallback: do a minimal `/chat/completions` request (may be slow due to inference/queue)
        const requestBody = {
            model: testModel || 'gpt-3.5-turbo',
            messages: [{ role: 'user', content: 'OK' }],
        };

        // Only add max_tokens and temperature if sendMaxTokens is not explicitly disabled
        if (providerId) {
            const provider = getAiConfig().providers.find(p => p.id === providerId);
            if (provider && provider.sendMaxTokens !== false) {
                requestBody.max_tokens = 1;
                requestBody.temperature = 0;
            }
        } else {
            requestBody.max_tokens = 1;
            requestBody.temperature = 0;
        }

        console.log(`[Test Provider] /models failed (${modelsResponse.status}) - falling back to chat/completions`);

        const startTime = Date.now();
        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${testApiKey}`,
            },
            body: JSON.stringify(requestBody),
        }, 15000);

        const responseTime = Date.now() - startTime;

        if (!response.ok) {
            const errorText = await response.text();
            let errorMessage = `连接失败: ${response.status}`;
            try {
                const errorJson = JSON.parse(errorText);
                errorMessage = errorJson.error?.message || errorJson.message || errorMessage;
            } catch {
                errorMessage = `${errorMessage} - ${errorText.slice(0, 200)}`;
            }
            return res.json({
                success: false,
                error: errorMessage,
                responseTime,
                models: {
                    ok: false,
                    status: modelsResponse.status,
                    responseTime: modelsResponseTime,
                },
            });
        }

        const data = await response.json().catch(() => ({}));
        const reply = data.choices?.[0]?.message?.content || '';

        console.log(`[Test Provider] Connection successful via /chat/completions. Response time: ${responseTime}ms`);

        return res.json({
            success: true,
            message: '连接成功（chat/completions）',
            responseTime,
            modelUsed: data.model || testModel,
            reply: String(reply || '').trim(),
            models: {
                ok: false,
                status: modelsResponse.status,
                responseTime: modelsResponseTime,
            },
        });
    } catch (error) {
        console.error('[Test Provider] Error:', error);
        res.status(500).json({
            success: false,
            error: error.message || '连接测试失败',
        });
    }
});

async function handleProviderModelsRequest(req, res) {
    try {
        const allowLoopback = getSafeAllowLoopback();
        const { providerId, baseUrl, apiKey } = req.body;

        let resolvedBaseUrl = baseUrl;
        let resolvedApiKey = apiKey;

        if (providerId) {
            const provider = getAiConfig().providers.find(p => p.id === providerId);
            if (!provider) {
                return res.status(404).json({ success: false, error: '未找到该服务商配置' });
            }
            resolvedBaseUrl = resolveBaseUrl(provider.baseUrl);
            resolvedApiKey = provider.apiKey;
        }
        // Raw credentials are allowed here only after ai:config:manage authorization.


        if (!resolvedBaseUrl || !resolvedApiKey) {
            return res.status(400).json({
                success: false,
                error: '缺少必要参数（Base URL / API Key）',
            });
        }

        if (String(resolvedApiKey).startsWith('***')) {
            return res.status(400).json({
                success: false,
                error: 'API Key 似乎被掩码了，请重新配置或使用 providerId 获取',
            });
        }

        const modelsEndpoint = buildModelsEndpoint(resolvedBaseUrl);
        try {
            await assertSafeHttpUrl(modelsEndpoint, { allowLoopback });
        } catch (e) {
            return res.status(400).json({
                success: false,
                error: '目标地址不被允许',
                details: e.message,
            });
        }

        const startTime = Date.now();
        const response = await fetchWithTimeout(modelsEndpoint, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${resolvedApiKey}`,
            },
        }, 12000);
        const responseTime = Date.now() - startTime;

        if (!response.ok) {
            const text = await response.text();
            return res.status(400).json({
                success: false,
                error: `获取模型失败: ${response.status}`,
                details: String(text || '').slice(0, 300),
                responseTime,
            });
        }

        const payload = await response.json().catch(() => null);

        const rawModels = [];
        if (payload && Array.isArray(payload.data)) rawModels.push(...payload.data);
        if (payload && Array.isArray(payload.models)) rawModels.push(...payload.models);
        if (Array.isArray(payload)) rawModels.push(...payload);

        const models = rawModels
            .map(item => {
                if (!item) return '';
                if (typeof item === 'string') return item;
                const id = item.id || item.name || item.model || item.displayName;
                return typeof id === 'string' ? id : '';
            })
            .map(m => String(m || '').trim())
            .filter(Boolean)
            .map(m => (m.startsWith('models/') ? m.slice('models/'.length) : m));

        const uniqueModels = Array.from(new Set(models)).sort((a, b) => a.localeCompare(b));

        return res.json({
            success: true,
            models: uniqueModels,
            responseTime,
        });
    } catch (error) {
        console.error('[Provider Models] Error:', error);
        return res.status(500).json({
            success: false,
            error: '获取模型列表失败',
            details: error.message,
        });
    }
}

// Fetch provider models (超级管理员 + 支持组)
// Keep both routes for compatibility: frontend uses `/api/ai/*` while other endpoints use `/api/*`
router.post('/provider-models', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), handleProviderModelsRequest);
router.post('/ai/provider-models', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), handleProviderModelsRequest);

module.exports = router;

module.exports.getAiConfig = getAiConfig;
module.exports.buildChatCompletionsEndpoint = buildChatCompletionsEndpoint;
module.exports.withStoredCustomPrompts = withStoredCustomPrompts;
module.exports.mergeStoredConfig = mergeStoredConfig;
module.exports.normalizeConfig = normalizeConfig;
