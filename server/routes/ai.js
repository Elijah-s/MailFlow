const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Op } = require('sequelize');

const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS, hasPermission } = require('../middleware/permissions');
const { assertSafeHttpUrl } = require('../utils/ssrfGuard');
const { TranslationCache, Email } = require('../models');
const { getEmailTextForTranslation, getLegacyEmailTextForTranslation } = require('../utils/translationText');
const translationJobs = require('../services/translationJobs');
const { logTokenUsage, estimateTokens } = require('../services/tokenUsageService');

const DEFAULT_AI_TIMEOUT_MS = 90_000;
const DEFAULT_TRANSLATION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function getTranslationInput(email) {
    return getEmailTextForTranslation(email, {
        maxChars: process.env.TRANSLATION_MAX_CHARS,
        maxLineLength: process.env.TRANSLATION_MAX_LINE_LENGTH,
    });
}

function getLegacyTranslationInput(email) {
    return getLegacyEmailTextForTranslation(email);
}

// Helper: Transform host.docker.internal to localhost in development mode
// This allows the same AI config to work in both dev (Node on host) and prod (Docker container)
function resolveBaseUrl(baseUrl) {
    if (!baseUrl) return baseUrl;
    // In development, host.docker.internal is not resolvable from the host machine
    // Convert it to localhost so the AI proxy works in both environments
    if (process.env.NODE_ENV !== 'production') {
        return baseUrl.replace(/host\.docker\.internal/g, 'localhost');
    }
    return baseUrl;
}

/**
 * Build an OpenAI-compatible `/chat/completions` endpoint from a user-provided baseUrl.
 *
 * Many OpenAI-compatible services expose the API under `/v1/...`. Some users may only
 * input an origin (e.g. `http://host:port`), so we default to `/v1/chat/completions`
 * unless the baseUrl already contains a `v1` path segment or already points to
 * `/chat/completions`.
 */
function buildChatCompletionsEndpoint(baseUrl) {
    const input = resolveBaseUrl(String(baseUrl || '').trim());
    if (!input) return input;

    // If user already provides the full endpoint, normalize trailing slashes and return.
    if (/\/chat\/completions\/?$/i.test(input)) {
        return input.replace(/\/+$/, '');
    }

    try {
        const parsed = new URL(input);
        const pathnameRaw = parsed.pathname || '/';
        const pathname = pathnameRaw.replace(/\/+$/, '') || '/';
        const hasV1Segment = /(^|\/)v1(\/|$)/.test(pathname);

        const endpointPath = (() => {
            if (pathname === '/' || pathname === '') {
                return hasV1Segment ? '/chat/completions' : '/v1/chat/completions';
            }
            return hasV1Segment
                ? `${pathname}/chat/completions`
                : `${pathname}/v1/chat/completions`;
        })();

        return `${parsed.origin}${endpointPath}`;
    } catch {
        // Fallback for non-URL inputs
        const normalized = input.replace(/\/+$/, '');
        if (normalized.endsWith('/v1')) return `${normalized}/chat/completions`;
        return `${normalized}/v1/chat/completions`;
    }
}

/**
 * Build an OpenAI-compatible `/models` endpoint from a user-provided baseUrl.
 *
 * This is used to test connectivity without triggering model inference (much faster).
 */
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

function buildSmartPolishSystemPrompt({ teamName, fromName, originalSubject, originalBodySnippet }) {
    const safeTeam = String(teamName || 'The Support Team');
    const safeFrom = String(fromName || 'there');
    const safeSubject = String(originalSubject || '');
    const safeSnippet = String(originalBodySnippet || '');

    return `You are a professional business email assistant for ${safeTeam}.

Goal: Convert the user's Chinese draft into a complete, professional reply email.

Context:
- From: ${safeFrom}
- Subject: ${safeSubject}
- Original snippet: ${safeSnippet}

Language rule:
- Detect the ORIGINAL email language from Context.
- If it is Chinese or English -> reply in English.
- If it is Japanese/Korean/German/French/Spanish -> reply in that language.
- Otherwise -> reply in the same language.

Output rules:
- First line: [DETECTED_LANGUAGE: English|Chinese|Japanese|Korean|German|French|Spanish|Other]
- Then output two sections with EXACT markers on their own lines:
  <<<REPLY>>>
  (the final reply email body in the target language)
  <<<ZH_REVIEW>>>
  (a Simplified Chinese translation of the reply for internal review)
- End both sections with signature: ${safeTeam}`;
}

// Helper: Extract text content from API response (supports both OpenAI and Gemini formats)
// OpenAI format: { choices: [{ message: { content: "..." } }] }
// Gemini format: { response: { candidates: [{ content: { parts: [{ text: "..." }] } }] } }
function extractTextFromResponse(data) {
    // Try OpenAI format first
    if (data.choices?.[0]?.message?.content) {
        return data.choices[0].message.content;
    }
    // Try Gemini native response format
    if (data.response?.candidates?.[0]?.content?.parts?.[0]?.text) {
        return data.response.candidates[0].content.parts[0].text;
    }
    // Try direct candidates format (some proxies)
    if (data.candidates?.[0]?.content?.parts?.[0]?.text) {
        return data.candidates[0].content.parts[0].text;
    }
    return null;
}

// Helper: Generate team name from account email domain
// e.g., "support@example.com" -> "The Example Team"
function getTeamNameFromEmail(email) {
    if (!email) return 'The Support Team';

    try {
        // Extract domain from email
        const domain = email.split('@')[1];
        if (!domain) return 'The Support Team';

        // Extract the main part of domain (before .com, .io, etc.)
        const domainParts = domain.split('.');
        const mainPart = domainParts[0];

        // Convert the domain prefix into a readable team name
        const teamName = mainPart
            .replace(/([a-z])([A-Z])/g, '$1 $2') // Add space before capitals
            .split(/[_-]/) // Split on underscores/hyphens
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join('');

        return `The ${teamName} Team`;
    } catch (e) {
        return 'The Support Team';
    }
}

// Config file path
const CONFIG_FILE = path.join(__dirname, '../ai-config.json');

// Load config from file or use default
function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const data = fs.readFileSync(CONFIG_FILE, 'utf8');
            return JSON.parse(data);
        }
    } catch (error) {
        console.error('[AI Config] Error loading config:', error);
    }

    // Return default config if file doesn't exist or error occurred
    return {
        providers: [],
        targetLanguage: 'zh-CN',
        // Feature assignment: which provider/model to use for each function
        featureAssignment: {
            translation: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
            polish: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
            analysis: { providerId: '', model: '', enabled: false },
            spamFilter: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' }
        }
    };
}

// Save config to file
function saveConfig(config) {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
        console.log('[AI Config] Configuration saved to file');
        return true;
    } catch (error) {
        console.error('[AI Config] Error saving config:', error);
        return false;
    }
}

// Initialize config
let aiConfig = loadConfig();

// Get available models (Public to authenticated users)
router.get('/ai/models', authMiddleware, (req, res) => {
    // Return only necessary info: provider id, name, and models list
    const availableModels = aiConfig.providers
        .filter(p => p.isActive)
        .map(p => ({
            id: p.id,
            name: p.name,
            models: p.models || []
        }));

    res.json(availableModels);
});

// Get AI configuration (超级管理员 + 支持组 + 运营组[只读])
router.get('/ai-config', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_VIEW), (req, res) => {
    const canManage = hasPermission(req.user, PERMISSIONS.AI_CONFIG_MANAGE);

    // Mask API keys and BaseURLs for view-only users
    const maskedConfig = {
        ...aiConfig,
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
router.post('/ai-config', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), (req, res) => {
    try {
        const { providers, targetLanguage, featureAssignment } = req.body;

        // Update providers, preserving real API keys if masked version is sent
        if (providers && Array.isArray(providers)) {
            aiConfig.providers = providers.map(newProvider => {
                // Find existing provider to preserve API key if it's masked
                const existing = aiConfig.providers.find(p => p.id === newProvider.id);

                return {
                    ...newProvider,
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
        if (!saveConfig(aiConfig)) {
            return res.status(500).json({ error: 'Failed to save configuration to file' });
        }

        console.log('[AI Config] Configuration updated:', {
            providerCount: aiConfig.providers.length,
            featureAssignment: aiConfig.featureAssignment,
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
        const isProduction = process.env.NODE_ENV === 'production';
        const allowLoopback = process.env.SSRF_ALLOW_LOOPBACK === 'true';
        const { providerId, baseUrl, apiKey, model } = req.body;

        // Get provider info - prioritize using stored config if providerId is provided
        let testBaseUrl = baseUrl;
        let testApiKey = apiKey;
        let testModel = model;

        // If providerId is provided, ALWAYS use the stored credentials from config
        // This ensures we test with the real API key, not the masked version
        if (providerId) {
            const provider = aiConfig.providers.find(p => p.id === providerId);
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
            const provider = aiConfig.providers.find(p => p.id === providerId);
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
        const isProduction = process.env.NODE_ENV === 'production';
        const allowLoopback = process.env.SSRF_ALLOW_LOOPBACK === 'true';
        const { providerId, baseUrl, apiKey } = req.body;

        let resolvedBaseUrl = baseUrl;
        let resolvedApiKey = apiKey;

        if (providerId) {
            const provider = aiConfig.providers.find(p => p.id === providerId);
            if (!provider) {
                return res.status(404).json({ success: false, error: '未找到该服务商配置' });
            }
            resolvedBaseUrl = resolveBaseUrl(provider.baseUrl);
            resolvedApiKey = provider.apiKey;
        }
        // Removed isProduction check to allow connecting with raw credentials (admin only)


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

// Translate text
router.post('/translate', authMiddleware, async (req, res) => {
    try {
        let { text, emailId, force, simple } = req.body;

        // 如果没有提供 text 但提供了 emailId，从数据库获取邮件内容
        // 这确保文本处理逻辑统一在后端，避免前端和预翻译的不一致
        if (!text && emailId) {
            const email = await Email.findByPk(emailId);
            if (!email) {
                return res.status(404).json({ error: '邮件不存在' });
            }
            text = getTranslationInput(email);
            if (!text) {
                return res.status(400).json({ error: '邮件没有可翻译的内容' });
            }
        }

        if (!text) {
            return res.status(400).json({ error: '请提供翻译内容或邮件ID' });
        }

        // Get provider based on feature assignment or fallback to active provider
        let provider, model;
        const translationAssignment = aiConfig.featureAssignment?.translation;

        if (translationAssignment?.providerId) {
            // Use assigned provider for translation
            provider = aiConfig.providers.find(p => p.id === translationAssignment.providerId);
            model = translationAssignment.model;
        }

        // Fallback to active provider (backwards compatibility)
        if (!provider) {
            provider = aiConfig.providers.find(p => p.isActive);
            model = provider?.models?.[0];
        }

        if (!provider) {
            return res.status(400).json({ error: '未配置翻译服务商' });
        }

        if (!provider.apiKey) {
            return res.status(400).json({ error: 'API Key 未配置' });
        }

        if (!model) {
            model = provider.models?.[0];
        }

        if (!model) {
            return res.status(400).json({ error: '未配置模型' });
        }

        // Get maxTokens from provider config or use default
        const maxTokens = provider.maxTokens || 8192;
        const timeoutMs = Number.isFinite(provider.timeoutMs) ? provider.timeoutMs : DEFAULT_AI_TIMEOUT_MS;
        const targetLanguage = aiConfig.targetLanguage || 'zh-CN';

        const sourceHash = crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
        const cacheKey = buildTranslationCacheKey({
            targetLanguage,
            sourceHash,
        });

        // Shared cache hit (cross-device) - skip if force=true
        if (!force) {
            try {
                const cached = await TranslationCache.findOne({ where: { cacheKey } });
                if (cached) {
                    const expired = cached.expiresAt && new Date(cached.expiresAt).getTime() <= Date.now();
                    if (!expired) {
                        const payload = parseCachedTranslation(cached.translation);
                        if (hasTranslationErrorSegments(payload)) {
                            console.warn(`[Translation] Cache contains error segments, skipping cache: ${cacheKey}`);
                        } else {
                            console.log(`[Translation] Cache hit: ${cacheKey}`);
                            return res.json({
                                translation: payload,
                                isStructured: Boolean(cached.isStructured),
                                cached: true,
                            });
                        }
                    }
                }
            } catch (cacheErr) {
                console.warn('[Translation] Cache read failed:', cacheErr.message);
            }
        } else {
            console.log(`[Translation] Force re-translate, skipping cache for: ${cacheKey}`);
        }

        console.log(`[Translation] Using provider: ${provider.name}, model: ${model}, maxTokens: ${maxTokens}, timeoutMs: ${timeoutMs}${simple ? ' (simple mode)' : ''}`);

        // Simple mode: direct text translation (for short text like email subjects)
        if (simple) {
            try {
                const translatedText = await translateWithOpenAICompatible(
                    text,
                    resolveBaseUrl(provider.baseUrl),
                    provider.apiKey,
                    model,
                    targetLanguage,
                    maxTokens,
                    timeoutMs,
                    provider.sendMaxTokens !== false
                );

                saveTranslationCache({
                    cacheKey,
                    emailId,
                    providerId: provider.id || provider.name || null,
                    model,
                    targetLanguage,
                    sourceHash,
                    isStructured: false,
                    translation: translatedText,
                }).catch(err => console.warn('[Translation] Cache write failed:', err.message));

                return res.json({ translation: translatedText, isStructured: false });
            } catch (simpleError) {
                console.error('[Translation] Simple translation error:', simpleError);
                return res.status(500).json({ error: simpleError.message || 'Translation failed' });
            }
        }

        // Call translation service
        // Try structured translation first for better UI alignment
        try {
            const translationSegments = await translateStructureWithOpenAICompatible(
                text,
                resolveBaseUrl(provider.baseUrl),
                provider.apiKey,
                model,
                targetLanguage,
                maxTokens,
                timeoutMs,
                provider.sendMaxTokens !== false  // Pass sendMaxTokens flag
            );

            if (!hasTranslationErrorSegments(translationSegments)) {
                saveTranslationCache({
                    cacheKey,
                    emailId,
                    providerId: provider.id || provider.name || null,
                    model,
                    targetLanguage,
                    sourceHash,
                    isStructured: true,
                    translation: translationSegments,
                }).catch(err => console.warn('[Translation] Cache write failed:', err.message));
            } else {
                console.warn('[Translation] Skipping cache write for error segments (structured)');
            }

            res.json({ translation: translationSegments, isStructured: true, ...(emailId ? { sourceText: text } : {}) });
        } catch (structureError) {
            console.warn('[Translation] Structured translation failed, falling back to text:', structureError.message);
            // Prefer paragraph-aligned fallback to keep UI row alignment
            const translationSegments = await translateByParagraphsWithOpenAICompatible(
                text,
                resolveBaseUrl(provider.baseUrl),
                provider.apiKey,
                model,
                targetLanguage,
                maxTokens,
                timeoutMs,
                provider.sendMaxTokens !== false  // Pass sendMaxTokens flag
            );

            if (!hasTranslationErrorSegments(translationSegments)) {
                saveTranslationCache({
                    cacheKey,
                    emailId,
                    providerId: provider.id || provider.name || null,
                    model,
                    targetLanguage,
                    sourceHash,
                    isStructured: true,
                    translation: translationSegments,
                }).catch(err => console.warn('[Translation] Cache write failed:', err.message));
            } else {
                console.warn('[Translation] Skipping cache write for error segments (fallback=paragraphs)');
            }

            res.json({ translation: translationSegments, isStructured: true, fallback: 'paragraphs', ...(emailId ? { sourceText: text } : {}) });
        }
    } catch (error) {
        console.error('[Translation] Error:', error);
        res.status(500).json({ error: error.message || 'Translation failed' });
    }
});

// ==========================================
// Async Translation Jobs (Root-cause fix for Nginx 120s timeout)
// ==========================================
router.post('/translate/jobs', authMiddleware, async (req, res) => {
    try {
        const { emailId, force = false, simple = false, type = 'body' } = req.body || {};
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) {
            return res.status(400).json({ error: '无效的邮件ID' });
        }

        const normalizedType = type === 'subject' ? 'subject' : 'body';
        const normalizedSimple = normalizedType === 'subject' ? true : Boolean(simple);

        const job = await translationJobs.enqueueEmailTranslation(id, { force, simple: normalizedSimple, type: normalizedType });
        res.json({ jobId: job.id, status: job.status });
    } catch (error) {
        console.error('[TranslationJob] Create error:', error);
        res.status(500).json({ error: error.message || 'Failed to create translation job' });
    }
});

router.get('/translate/jobs/:jobId', authMiddleware, async (req, res) => {
    try {
        // Job status must never be cached; otherwise clients may get 304 and miss state transitions.
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.set('Surrogate-Control', 'no-store');

        const jobId = Number.parseInt(String(req.params.jobId || ''), 10);
        if (!Number.isFinite(jobId) || jobId <= 0) {
            return res.status(400).json({ error: '无效的任务ID' });
        }

        const job = await translationJobs.getJob(jobId);
        if (!job) return res.status(404).json({ error: '任务不存在' });

        let translation = null;
        if (job.translation) {
            try {
                translation = JSON.parse(job.translation);
            } catch {
                translation = job.translation;
            }
        }

        // Historical bug: jobs may be marked succeeded but contain placeholder error segments.
        // If detected, requeue the job so clients won't display "[Translation Error: ...]".
        if (job.status === 'succeeded' && translation && hasTranslationErrorSegments(translation)) {
            await translationJobs.requeueJob(job.id, '检测到翻译结果包含错误段落（terminated），已自动重试');
            const fresh = await translationJobs.getJob(jobId);
            return res.json({
                jobId: fresh.id,
                emailId: fresh.emailId,
                type: fresh.type,
                status: fresh.status,
                attempts: fresh.attempts,
                maxAttempts: fresh.maxAttempts,
                nextRunAt: fresh.nextRunAt,
                startedAt: fresh.startedAt,
                finishedAt: fresh.finishedAt,
                error: fresh.error,
                isStructured: fresh.isStructured,
                translation: null,
                sourceText: fresh.sourceText,
            });
        }

        res.json({
            jobId: job.id,
            emailId: job.emailId,
            type: job.type,
            status: job.status,
            attempts: job.attempts,
            maxAttempts: job.maxAttempts,
            nextRunAt: job.nextRunAt,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            error: job.error,
            isStructured: job.isStructured,
            translation,
            sourceText: job.sourceText,
        });
    } catch (error) {
        console.error('[TranslationJob] Get error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch translation job' });
    }
});

router.get('/translate/jobs/by-email/:emailId', authMiddleware, async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.set('Surrogate-Control', 'no-store');

        const emailId = Number.parseInt(String(req.params.emailId || ''), 10);
        if (!Number.isFinite(emailId) || emailId <= 0) {
            return res.status(400).json({ error: '无效的邮件ID' });
        }
        const type = req.query?.type === 'subject' ? 'subject' : 'body';

        // Only return in-flight jobs. Completed jobs should be served via translation cache.
        const job = await translationJobs.getLatestJobForEmail(emailId, type, { inFlightOnly: true });
        if (!job) return res.json({ jobId: null });
        res.json({ jobId: job.id, status: job.status });
    } catch (error) {
        console.error('[TranslationJob] By-email error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch translation job' });
    }
});

// 获取邮件的缓存翻译（用于自动显示预翻译内容）
router.get('/translate/cache/:emailId', authMiddleware, async (req, res) => {
    try {
        // Cache must never be cached; otherwise users may miss newly generated pre-translation.
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.set('Surrogate-Control', 'no-store');

        const emailId = parseInt(req.params.emailId, 10);
        if (!Number.isFinite(emailId)) {
            return res.status(400).json({ error: '无效的邮件ID' });
        }

        // 从数据库获取邮件
        const email = await Email.findByPk(emailId);
        if (!email) {
            return res.status(404).json({ error: '邮件不存在' });
        }

        // 获取翻译服务商配置（与 translate 接口保持一致）
        let provider, model;
        const translationAssignment = aiConfig.featureAssignment?.translation;

        if (translationAssignment?.providerId) {
            provider = aiConfig.providers.find(p => p.id === translationAssignment.providerId);
            model = translationAssignment.model;
        }

        if (!provider) {
            provider = aiConfig.providers.find(p => p.isActive);
            model = provider?.models?.[0];
        }

        if (!provider || !model) {
            return res.json({ cached: false });
        }

        const targetLanguage = aiConfig.targetLanguage || 'zh-CN';

        // 生成 hash（先用新口径，若 miss 再回退旧口径，保证历史预翻译可显示）
        const text = getTranslationInput(email);
        const legacyText = !text ? '' : getLegacyTranslationInput(email);

        if (!text) return res.json({ cached: false });

        const sourceHash = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
        const cacheKey = buildTranslationCacheKey({
            targetLanguage,
            sourceHash,
        });

        const legacySourceHash = legacyText
            ? crypto.createHash('sha256').update(legacyText, 'utf8').digest('hex')
            : null;
        const legacyCacheKey = legacySourceHash
            ? buildTranslationCacheKey({
                targetLanguage,
                sourceHash: legacySourceHash,
            })
            : null;

        // 查找缓存：
        // 1) 优先用“当前 provider/model”的 cacheKey（命中最快）
        // 2) 若用户切换过服务商/模型，则回退到“同 emailId + 同 sourceHash + 同语言”的任意缓存
        //    这样预翻译的结果仍可自动显示（避免因切换服务商导致 UI 看起来像“没有预翻译”）
        const now = new Date();
        const noErrorTranslation = { [Op.notILike]: '%[Translation Error:%' };

        let cached = await TranslationCache.findOne({ where: { cacheKey, translation: noErrorTranslation } });
        if (!cached && legacyCacheKey) {
            cached = await TranslationCache.findOne({ where: { cacheKey: legacyCacheKey, translation: noErrorTranslation } });
        }
        if (!cached) {
            cached = await TranslationCache.findOne({
                where: {
                    emailId,
                    targetLanguage,
                    sourceHash,
                    isStructured: true,
                    translation: noErrorTranslation,
                    [Op.or]: [
                        { expiresAt: null },
                        { expiresAt: { [Op.gt]: now } },
                    ],
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            });
        }
        if (!cached && legacySourceHash) {
            cached = await TranslationCache.findOne({
                where: {
                    emailId,
                    targetLanguage,
                    sourceHash: legacySourceHash,
                    isStructured: true,
                    translation: noErrorTranslation,
                    [Op.or]: [
                        { expiresAt: null },
                        { expiresAt: { [Op.gt]: now } },
                    ],
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            });
        }
        if (!cached) {
            // Absolute fallback: show latest cache for this emailId (may come from old hashing/provider),
            // better than showing nothing. Still respects expiry.
            cached = await TranslationCache.findOne({
                where: {
                    emailId,
                    targetLanguage,
                    isStructured: true,
                    translation: noErrorTranslation,
                    [Op.or]: [
                        { expiresAt: null },
                        { expiresAt: { [Op.gt]: now } },
                    ],
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            });
        }

        if (!cached) return res.json({ cached: false });

        // 检查是否过期
        const expired = cached.expiresAt && new Date(cached.expiresAt).getTime() <= Date.now();
        if (expired) {
            return res.json({ cached: false });
        }

        // 解析缓存内容
        const translation = parseCachedTranslation(cached.translation);
        if (hasTranslationErrorSegments(translation)) {
            return res.json({ cached: false });
        }

        // 同时获取主题翻译（如果有）
        let subjectTranslation = null;
        const subjectText = (email.subject || '').trim();
        if (subjectText) {
            const subjectHash = crypto.createHash('sha256').update(subjectText, 'utf8').digest('hex');
            const subjectCacheKey = buildTranslationCacheKey({
                targetLanguage,
                sourceHash: subjectHash,
            });
            let subjectCached = await TranslationCache.findOne({ where: { cacheKey: subjectCacheKey, translation: noErrorTranslation } });
            if (!subjectCached) {
                subjectCached = await TranslationCache.findOne({
                    where: {
                        emailId,
                        targetLanguage,
                        sourceHash: subjectHash,
                        isStructured: false,
                        translation: noErrorTranslation,
                        [Op.or]: [
                            { expiresAt: null },
                            { expiresAt: { [Op.gt]: now } },
                        ],
                    },
                    order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                });
            }
            if (subjectCached && (!subjectCached.expiresAt || new Date(subjectCached.expiresAt).getTime() > Date.now())) {
                const parsedSubject = parseCachedTranslation(subjectCached.translation);
                if (!hasTranslationErrorSegments(parsedSubject)) {
                    subjectTranslation = parsedSubject;
                }
            }
        }

        console.log(`[Translation] Cache hit for email #${emailId}`);
        res.json({
            cached: true,
            translation,
            subjectTranslation,
            isStructured: Boolean(cached.isStructured),
            sourceText: text,
        });

    } catch (error) {
        console.error('[Translation Cache] Error:', error);
        res.status(500).json({ error: error.message || 'Failed to get cached translation' });
    }
});

function fetchWithTimeout(url, options, timeoutMs = DEFAULT_AI_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    return fetch(url, { ...options, signal: controller.signal })
        .catch(err => {
            if (err?.name === 'AbortError') {
                throw new Error('AI 请求超时');
            }
            throw err;
        })
        .finally(() => clearTimeout(timeout));
}

/**
 * 构建翻译缓存键
 * 注意：缓存 key 不绑定 providerId/model，确保切换服务商/模型后仍能命中缓存
 */
function buildTranslationCacheKey({ targetLanguage, sourceHash }) {
    const safeLang = String(targetLanguage || 'zh-CN');
    return `tr:${safeLang}:${sourceHash}`;
}

function parseCachedTranslation(value) {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return '';

    // Try JSON first (structured segments)
    try {
        return JSON.parse(trimmed);
    } catch {
        return trimmed;
    }
}

async function saveTranslationCache({ cacheKey, emailId, providerId, model, targetLanguage, sourceHash, isStructured, translation }) {
    const expiresAt = new Date(Date.now() + DEFAULT_TRANSLATION_CACHE_TTL_MS);
    const serialized = typeof translation === 'string' ? translation : JSON.stringify(translation);

    await TranslationCache.upsert({
        cacheKey,
        emailId: Number.isFinite(Number(emailId)) ? Number(emailId) : null,
        providerId: providerId ? String(providerId) : null,
        model: model ? String(model) : null,
        targetLanguage: String(targetLanguage || 'zh-CN'),
        sourceHash,
        isStructured: Boolean(isStructured),
        translation: serialized,
        expiresAt,
    });
}

function splitSourceText(text) {
    const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];

    const byBlankLines = normalized
        .split(/\n\s*\n+/)
        .map(p => p.trim())
        .filter(Boolean);
    if (byBlankLines.length > 1) return byBlankLines;

    const bySingleLines = normalized
        .split(/\n+/)
        .map(p => p.trim())
        .filter(Boolean);
    if (bySingleLines.length > 1) return bySingleLines;

    return [normalized];
}

function hardSplitText(text, maxLength) {
    const input = String(text || '');
    if (input.length <= maxLength) return [input];

    const parts = [];
    let start = 0;
    while (start < input.length) {
        const end = Math.min(start + maxLength, input.length);
        if (end === input.length) {
            parts.push(input.slice(start));
            break;
        }

        const windowStart = Math.max(start, end - 80);
        const window = input.slice(windowStart, end);
        const lastSpace = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'), window.lastIndexOf('\t'));
        const splitAt = lastSpace >= 0 ? windowStart + lastSpace : end;

        parts.push(input.slice(start, splitAt));
        start = splitAt;
    }
    return parts;
}

async function mapWithConcurrency(items, limit, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;

    const workers = Array.from({ length: Math.max(1, limit) }, async () => {
        while (nextIndex < items.length) {
            const current = nextIndex++;
            results[current] = await mapper(items[current], current);
        }
    });

    await Promise.all(workers);
    return results;
}

function extractJsonCandidate(content) {
    const raw = String(content || '').trim();
    if (!raw) return raw;

    const jsonMatch = raw.match(/```json\s*([\s\S]*?)\s*```/i) || raw.match(/```\s*([\s\S]*?)\s*```/);
    if (jsonMatch?.[1]) return jsonMatch[1].trim();

    const firstBracket = raw.indexOf('[');
    const lastBracket = raw.lastIndexOf(']');
    if (firstBracket >= 0 && lastBracket > firstBracket) {
        return raw.slice(firstBracket, lastBracket + 1).trim();
    }

    return raw;
}

function hasTranslationErrorSegments(payload) {
    if (!payload) return false;
    if (typeof payload === 'string') return payload.includes('[Translation Error:');
    if (!Array.isArray(payload)) return false;
    return payload.some(item => typeof item?.translated === 'string' && item.translated.includes('[Translation Error:'));
}

function parseSegmentedMarkerOutput(output, markerPrefix, expectedCount) {
    const text = String(output || '');
    const re = new RegExp(`<<<${markerPrefix}_(\\\\d+)>>>`, 'g');

    const hits = [];
    let match;
    while ((match = re.exec(text)) !== null) {
        hits.push({ index: Number(match[1]), start: match.index, end: re.lastIndex });
    }

    if (hits.length === 0) return null;

    const results = new Array(expectedCount).fill('');
    for (let i = 0; i < hits.length; i++) {
        const cur = hits[i];
        const next = hits[i + 1];
        const contentStart = cur.end;
        const contentEnd = next ? next.start : text.length;
        const chunk = text.slice(contentStart, contentEnd).trim();
        if (Number.isFinite(cur.index) && cur.index >= 0 && cur.index < expectedCount) {
            results[cur.index] = chunk;
        }
    }

    return results;
}

async function translateAlignedByMarkersWithOpenAICompatible(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true) {
    const paragraphs = splitSourceText(text);
    if (paragraphs.length === 0) return [];

    if (paragraphs.length === 1) {
        const translated = await translateWithOpenAICompatible(paragraphs[0], baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
        return [{ original: paragraphs[0], translated: String(translated || '').trim() }];
    }

    const languageMap = {
        'zh-CN': 'Simplified Chinese',
        'zh-TW': 'Traditional Chinese',
        'en': 'English',
    };

    const targetLangName = languageMap[targetLanguage] || 'Simplified Chinese';
    const markerPrefix = 'SEG';

    const segmentsText = paragraphs
        .map((p, i) => `<<<${markerPrefix}_${i}>>>\n${p}`)
        .join('\n\n');

    const prompt = `Translate each segment to ${targetLangName}.\n` +
        `Return ONLY the translated segments with the SAME markers, in the SAME order.\n` +
        `Rules:\n` +
        `- Output format must be:\n` +
        `  <<<${markerPrefix}_0>>>\n  <translation>\n  <<<${markerPrefix}_1>>>\n  <translation>\n  ...\n` +
        `- Do NOT wrap with markdown/code fences.\n` +
        `- Do NOT add any explanation text.\n\n---\n\nSegments:\n${segmentsText}`;

    // NOTE: The prompt already contains the target language, but we still pass targetLanguage
    // so the underlying translator keeps consistent behavior (e.g., system-wide language mapping).
    const translatedAll = await translateWithOpenAICompatible(prompt, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
    const parsed = parseSegmentedMarkerOutput(translatedAll, markerPrefix, paragraphs.length);

    if (!parsed) {
        throw new Error('Failed to parse marker-aligned translation');
    }

    return paragraphs.map((original, i) => ({
        original,
        translated: String(parsed[i] || '').trim(),
    }));
}

// Helper to chunk text for parallel processing
function chunkText(text, maxLength = 1500) {
    const paragraphs = splitSourceText(text);
    if (paragraphs.length === 0) return [];

    const chunks = [];
    let currentChunk = '';

    for (const paragraph of paragraphs) {
        const part = paragraph + '\n\n';

        if (currentChunk.length + part.length > maxLength && currentChunk.trim().length > 0) {
            chunks.push(currentChunk.trim());
            currentChunk = '';
        }

        if (part.length > maxLength) {
            const hardParts = hardSplitText(paragraph, maxLength);
            for (const hp of hardParts) {
                if (hp.trim()) chunks.push(hp.trim());
            }
            continue;
        }

        currentChunk += part;
    }

    if (currentChunk.trim().length > 0) {
        chunks.push(currentChunk.trim());
    }

    return chunks;
}

// OpenAI-compatible structured translation function (Main Entry)
async function translateStructureWithOpenAICompatible(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true) {
    const input = String(text || '');

    // Fewer, larger chunks reduces request overhead for slow/queued providers.
    // Only chunk when the text is truly large.
    const chunkSize = input.length <= 9000 ? input.length : 6000;
    const chunks = chunkText(input, chunkSize);

    if (chunks.length <= 1) {
        const chunk = chunks[0] || input;
        try {
            return await translateStructureChunk(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
        } catch (err) {
            const msg = String(err?.message || '');
            if (msg.includes('Invalid JSON response')) {
                console.warn('[Translation] Structured JSON invalid; falling back to plain translation for single chunk');
                try {
                    return await translateAlignedByMarkersWithOpenAICompatible(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
                } catch (fallbackErr) {
                    console.warn('[Translation] Marker-aligned fallback failed; using whole-chunk translation:', fallbackErr.message);
                    const translated = await translateWithOpenAICompatible(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
                    return [{ original: chunk, translated: String(translated || '').trim() }];
                }
            }
            throw err;
        }
    }

    console.log(`[Translation] Splitting text into ${chunks.length} chunks (size≈${chunkSize})...`);

    // Bounded concurrency; many public providers queue concurrent requests per key anyway.
    const concurrency = Math.min(2, chunks.length);
    const results = await mapWithConcurrency(chunks, concurrency, async (chunk, index) => {
        try {
            return await translateStructureChunk(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
        } catch (err) {
            console.error(`[Translation] Chunk ${index} failed:`, err.message);
            const msg = String(err?.message || '');

            // If structured JSON parsing fails, fall back to plain translation so users don't see JSON errors.
            if (msg.includes('Invalid JSON response')) {
                try {
                    console.warn(`[Translation] Chunk ${index} JSON invalid; falling back to marker-aligned translation...`);
                    return await translateAlignedByMarkersWithOpenAICompatible(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
                } catch (fallbackErr) {
                    console.error(`[Translation] Chunk ${index} marker-aligned fallback failed:`, fallbackErr.message);
                }
            }

            // Return a fallback object so we don't break the entire flow
            return [{
                original: chunk,
                translated: `[Translation Error: ${msg || 'Unknown error'}]`
            }];
        }
    });

    // 3. Merging
    return results.flat();
}

// Actual API call for a single chunk
async function translateStructureChunk(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true) {
    const endpoint = buildChatCompletionsEndpoint(baseUrl);

    const languageMap = {
        'zh-CN': 'Simplified Chinese',
        'zh-TW': 'Traditional Chinese',
        'en': 'English',
    };

    const targetLangName = languageMap[targetLanguage] || 'Simplified Chinese';

    const systemPrompt = `Translate the email text to ${targetLangName}.
Return ONLY a JSON array of objects: [{\"original\":\"...\",\"translated\":\"...\"}, ...].
Rules:
- Keep paragraph boundaries (do not merge unrelated parts).
- \"original\" must be the exact source text for that segment.`;

    // Build messages - some APIs (like Tongyi Qianwen) don't support 'system' role
    // Combine system prompt with user message for broader compatibility
    const messages = [
        {
            role: 'user',
            content: `${systemPrompt}\n\n---\n\nText to translate:\n${text}`,
        },
    ];

    const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            model: model,
            messages: messages,
            temperature: 0,
            ...(sendMaxTokens && { max_tokens: maxTokens }),
        }),
    }, timeoutMs);

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`API request failed: ${response.status} ${errorText}`);
    }

    const data = await response.json();
    const content = extractTextFromResponse(data)?.trim();

    if (!content) {
        throw new Error('Empty response from AI');
    }

    const jsonStr = extractJsonCandidate(content);


    try {
        const parsed = JSON.parse(jsonStr);
        if (!Array.isArray(parsed)) {
            throw new Error('Response is not an array');
        }

        // Log the structure for debugging
        console.log(`[Translation] Parsed ${parsed.length} segments from model response`);

        // Validate that each segment has both original and translated
        const validatedSegments = parsed.map((segment, index) => {
            if (!segment.original || segment.original.trim() === '') {
                console.warn(`[Translation] Segment ${index} missing original text, has translation: "${segment.translated?.substring(0, 50)}..."`);
                // Keep the segment but mark it as potentially problematic
                return {
                    original: segment.original || '',
                    translated: segment.translated || ''
                };
            }
            return {
                original: segment.original,
                translated: segment.translated || ''
            };
        });

        // If we have segments with missing originals, try to reconstruct from source text
        const hasEmptyOriginals = validatedSegments.some(s => !s.original || s.original.trim() === '');
        if (hasEmptyOriginals) {
            console.warn('[Translation] Some segments have empty original text. Attempting intelligent reconstruction...');

            // Strategy 1: Split by double newlines (paragraphs)
            let sourceParagraphs = text.split(/\n\n+/).map(p => p.trim()).filter(Boolean);

            // Strategy 2: If not enough paragraphs, try single newlines
            if (sourceParagraphs.length < validatedSegments.length) {
                const altSplit = text.split(/\n+/).map(p => p.trim()).filter(Boolean);
                sourceParagraphs = altSplit;
            }

            // Strategy 3: If counts are very different, try sentence-based split
            if (Math.abs(sourceParagraphs.length - validatedSegments.length) > validatedSegments.length * 0.3) {
                // Split by common sentence terminators (works for most languages)
                const sentenceSplit = text.split(/[.!?。！？]+\s+/).map(p => p.trim()).filter(Boolean);
                if (Math.abs(sentenceSplit.length - validatedSegments.length) < Math.abs(sourceParagraphs.length - validatedSegments.length)) {
                    sourceParagraphs = sentenceSplit;
                }
            }

            console.log(`[Translation] Source has ${sourceParagraphs.length} segments, AI returned ${validatedSegments.length} segments`);

            // Intelligent matching algorithm
            const reconstructed = [];
            let sourceIdx = 0;

            for (let i = 0; i < validatedSegments.length; i++) {
                const segment = validatedSegments[i];

                // If segment already has original text, use it
                if (segment.original && segment.original.trim()) {
                    reconstructed.push(segment);
                    // Try to advance source index to skip this paragraph
                    const matchIdx = sourceParagraphs.findIndex((p, idx) =>
                        idx >= sourceIdx && p === segment.original
                    );
                    if (matchIdx >= 0) {
                        sourceIdx = matchIdx + 1;
                    }
                    continue;
                }

                // Segment is missing original - try to fill it
                if (sourceIdx < sourceParagraphs.length) {
                    // Use next available source paragraph
                    reconstructed.push({
                        original: sourceParagraphs[sourceIdx],
                        translated: segment.translated
                    });
                    sourceIdx++;
                    console.log(`[Translation] Filled segment ${i} with source paragraph ${sourceIdx - 1}`);
                } else {
                    // No more source paragraphs - merge remaining translations
                    console.warn(`[Translation] Ran out of source paragraphs at segment ${i}, keeping translation only`);
                    reconstructed.push({
                        original: '', // Empty original
                        translated: segment.translated
                    });
                }
            }

            // If there are leftover source paragraphs, it means AI merged some
            // This is acceptable, we've done our best to match
            if (sourceIdx < sourceParagraphs.length) {
                console.log(`[Translation] ${sourceParagraphs.length - sourceIdx} source paragraphs were merged by AI`);
            }

            return reconstructed;
        }

        return validatedSegments;
    } catch (e) {
        console.error('Failed to parse structured translation JSON:', jsonStr);
        throw new Error('Invalid JSON response');
    }
}

async function translateByParagraphsWithOpenAICompatible(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true) {
    const paragraphs = splitSourceText(text);
    if (paragraphs.length === 0) return [];

    // Avoid excessive API calls on extremely fragmented emails.
    const MAX_SEGMENTS = 60;
    const segments = paragraphs.length <= MAX_SEGMENTS ? paragraphs : chunkText(text, 1500);

    const translatedList = await mapWithConcurrency(segments, 3, async (segmentText) => {
        const translated = await translateWithOpenAICompatible(segmentText, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens);
        return String(translated || '').trim();
    });

    return segments.map((original, i) => ({
        original,
        translated: translatedList[i] || ''
    }));
}

// Polish text
// Helper: Check if error is retryable/failover-worthy
function isFailoverError(err) {
    if (!err) return false;
    const msg = String(err.message || err || '');
    return (
        msg.includes('terminated') ||
        msg.includes('中断') ||
        msg.includes('超时') ||
        msg.includes('AbortError') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('ECONNRESET') ||
        msg.includes('ECONN') ||
        msg.includes('socket') ||
        msg.includes('503') ||
        msg.includes('502') ||
        msg.includes('504') ||
        msg.includes('429') ||
        msg.includes('rate') ||
        msg.includes('timeout')
    );
}

// Encapsulated polish logic
async function tryPolishWithProvider(text, provider, model, style) {
    if (!provider || !provider.apiKey || !model) {
        throw new Error('Invalid provider configuration');
    }

    console.log(`[Polish] Using provider: ${provider.name}, model: ${model}`);

    return polishWithOpenAICompatible(
        text,
        resolveBaseUrl(provider.baseUrl),
        provider.apiKey,
        model,
        style
    );
}

router.post('/polish', authMiddleware, async (req, res) => {
    try {
        const { text, style = 'professional' } = req.body;

        // Get config
        const polishAssignment = aiConfig.featureAssignment?.polish;

        // 1. Determine Primary Provider
        let primaryProvider = null;
        let primaryModel = null;

        if (polishAssignment?.providerId) {
            primaryProvider = aiConfig.providers.find(p => p.id === polishAssignment.providerId);
            primaryModel = polishAssignment.model;
        }

        // Fallback to active provider if no specific assignment
        if (!primaryProvider) {
            primaryProvider = aiConfig.providers.find(p => p.isActive);
            primaryModel = primaryProvider?.models?.[0];
        }

        if (!primaryProvider) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }

        // Ensure model is set
        if (!primaryModel) primaryModel = primaryProvider.models?.[0];

        // 2. Determine Fallback Provider
        let fallbackProvider = null;
        let fallbackModel = null;

        if (polishAssignment?.fallbackProviderId) {
            fallbackProvider = aiConfig.providers.find(p => p.id === polishAssignment.fallbackProviderId);
            fallbackModel = polishAssignment.fallbackModel;
            if (fallbackProvider && !fallbackModel) fallbackModel = fallbackProvider.models?.[0];
        }

        // 3. Try Polish (Primary)
        try {
            const polished = await tryPolishWithProvider(text, primaryProvider, primaryModel, style);
            // 记录 token 消耗
            const polishedText = polished?.polished || (typeof polished === 'string' ? polished : '');
            const promptEst = estimateTokens(text);
            const completionEst = estimateTokens(polishedText);
            logTokenUsage({
                feature: 'polish',
                providerId: primaryProvider.id || primaryProvider.name,
                model: primaryModel,
                promptTokens: promptEst,
                completionTokens: completionEst,
                totalTokens: promptEst + completionEst,
            });
            return res.json({ polished });
        } catch (primaryErr) {
            // 4. Check Failover
            const canFailover = fallbackProvider && isFailoverError(primaryErr);

            if (!canFailover) {
                console.error(`[Polish] Primary provider failed: ${primaryErr.message}`);
                throw primaryErr;
            }

            console.warn(`[Polish] Primary provider failed (${primaryErr.message}), switching to fallback: ${fallbackProvider.name}`);

            // 5. Try Polish (Fallback)
            try {
                const polished = await tryPolishWithProvider(text, fallbackProvider, fallbackModel, style);
                // 记录 token 消耗（fallback）
                const polishedText = polished?.polished || (typeof polished === 'string' ? polished : '');
                const promptEst = estimateTokens(text);
                const completionEst = estimateTokens(polishedText);
                logTokenUsage({
                    feature: 'polish',
                    providerId: fallbackProvider.id || fallbackProvider.name,
                    model: fallbackModel,
                    promptTokens: promptEst,
                    completionTokens: completionEst,
                    totalTokens: promptEst + completionEst,
                });
                return res.json({ polished, usedFallback: true });
            } catch (fallbackErr) {
                console.error(`[Polish] Fallback provider also failed: ${fallbackErr.message}`);
                throw fallbackErr;
            }
        }
    } catch (error) {
        console.error('[Polish] Error:', error);
        res.status(500).json({ error: error.message || 'Polish failed' });
    }
});

// Smart Polish - Intelligent email reply formatting with translation
// 封装 Smart Polish 单次调用逻辑
async function trySmartPolishWithProvider(text, originalEmail, provider, model, teamName) {
    if (!provider || !provider.apiKey || !model) {
        throw new Error('Invalid provider configuration');
    }

    console.log(`[Smart Polish] Using provider: ${provider.name}, model: ${model}, team: ${teamName}`);

    const result = await smartPolishWithOpenAICompatible(
        text,
        originalEmail,
        resolveBaseUrl(provider.baseUrl),
        provider.apiKey,
        model,
        teamName,
        {
            timeoutMs: Number.isFinite(provider.timeoutMs) ? provider.timeoutMs : DEFAULT_AI_TIMEOUT_MS,
            sendMaxTokens: provider.sendMaxTokens !== false,
            maxTokens: provider.maxTokens || 1200,
        }
    );

    // 如果润色结果不是中文，翻译成中文供审阅
    let polishedChinese = result.polishedChinese || null;
    const isChinese = result.targetLanguage === 'Chinese' ||
        result.targetLanguage === 'Simplified Chinese' ||
        result.targetLanguage === 'Traditional Chinese' ||
        result.targetLanguage === 'zh-CN' ||
        result.targetLanguage === 'zh-TW';

    if (!polishedChinese && !isChinese && result.polished) {
        try {
            console.log(`[Smart Polish] Translating polished text (${result.targetLanguage}) to Chinese for review...`);
            polishedChinese = await translateWithOpenAICompatible(
                result.polished,
                resolveBaseUrl(provider.baseUrl),
                provider.apiKey,
                model,
                'zh-CN',
                provider.maxTokens || 8192
            );
            console.log('[Smart Polish] Chinese translation completed');
        } catch (translateError) {
            console.error('[Smart Polish] Failed to translate to Chinese:', translateError.message);
        }
    }

    return { ...result, polishedChinese };
}

router.post('/ai/smart-polish', authMiddleware, async (req, res) => {
    try {
        const { text, originalEmail, accountEmail } = req.body;
        const polishAssignment = aiConfig.featureAssignment?.polish;

        // 1. 确定主服务商
        let primaryProvider = null;
        let primaryModel = null;

        if (polishAssignment?.providerId) {
            primaryProvider = aiConfig.providers.find(p => p.id === polishAssignment.providerId);
            primaryModel = polishAssignment.model;
        }

        if (!primaryProvider) {
            primaryProvider = aiConfig.providers.find(p => p.isActive);
            primaryModel = primaryProvider?.models?.[0];
        }

        if (!primaryProvider) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }
        if (!primaryProvider.apiKey) {
            return res.status(400).json({ error: 'API Key 未配置' });
        }
        if (!primaryModel) primaryModel = primaryProvider.models?.[0];
        if (!primaryModel) {
            return res.status(400).json({ error: '未配置模型' });
        }

        // 2. 确定备用服务商
        let fallbackProvider = null;
        let fallbackModel = null;

        if (polishAssignment?.fallbackProviderId) {
            fallbackProvider = aiConfig.providers.find(p => p.id === polishAssignment.fallbackProviderId);
            fallbackModel = polishAssignment.fallbackModel;
            if (fallbackProvider && !fallbackModel) fallbackModel = fallbackProvider.models?.[0];
        }

        const teamName = getTeamNameFromEmail(accountEmail);

        // 3. 尝试主服务商
        try {
            const result = await trySmartPolishWithProvider(text, originalEmail, primaryProvider, primaryModel, teamName);
            return res.json(result);
        } catch (primaryErr) {
            // 4. 判断是否需要故障转移
            const canFailover = fallbackProvider && isFailoverError(primaryErr);

            if (!canFailover) {
                console.error(`[Smart Polish] Primary provider failed: ${primaryErr.message}`);
                throw primaryErr;
            }

            console.warn(`[Smart Polish] Primary provider failed (${primaryErr.message}), switching to fallback: ${fallbackProvider.name}`);

            // 5. 尝试备用服务商
            try {
                const result = await trySmartPolishWithProvider(text, originalEmail, fallbackProvider, fallbackModel, teamName);
                return res.json({ ...result, usedFallback: true });
            } catch (fallbackErr) {
                console.error(`[Smart Polish] Fallback provider also failed: ${fallbackErr.message}`);
                throw fallbackErr;
            }
        }
    } catch (error) {
        console.error('[Smart Polish] Error:', error);
        res.status(500).json({ error: error.message || 'Smart polish failed' });
    }
});

// Streaming Smart Polish - SSE endpoint for real-time text generation
// 封装流式调用核心逻辑
async function executeSmartPolishStream(provider, model, text, originalEmail, teamName, sendEvent) {
    const fromName = originalEmail?.fromName || originalEmail?.from || 'there';
    const originalBody = originalEmail?.body || '';
    const originalSubject = originalEmail?.subject || '';

    const systemPrompt = buildSmartPolishSystemPrompt({
        teamName,
        fromName,
        originalSubject,
        originalBodySnippet: originalBody.substring(0, 200),
    });

    const endpoint = buildChatCompletionsEndpoint(provider.baseUrl);
    const timeoutMs = Number.isFinite(provider.timeoutMs) ? provider.timeoutMs : DEFAULT_AI_TIMEOUT_MS;
    const maxTokens = provider.maxTokens || 4096;

    console.log(`[Smart Polish Stream] Using provider: ${provider.name}, model: ${model}, team: ${teamName}`);

    const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify({
            model: model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: String(text || '') }
            ],
            stream: true,
            temperature: 0.4,
            ...(provider.sendMaxTokens !== false && { max_tokens: maxTokens }),
        }),
    }, timeoutMs);

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`API request failed: ${response.status} - ${errorText}`);
    }

    // 处理流式响应
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let fullText = '';
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
            if (line.startsWith('data: ')) {
                const data = line.slice(6).trim();

                if (data === '[DONE]') {
                    continue;
                }

                try {
                    const parsed = JSON.parse(data);
                    const chunk = parsed.choices?.[0]?.delta?.content;
                    const geminiChunk = parsed.response?.candidates?.[0]?.content?.parts?.[0]?.text;
                    const textChunk = chunk || geminiChunk;

                    if (textChunk) {
                        fullText += textChunk;
                        sendEvent({ chunk: textChunk });
                    }
                } catch (e) {
                    // Skip unparseable lines
                }
            }
        }
    }

    return fullText;
}

// 解析流式输出结果
function parseSmartPolishStreamResult(fullText, text) {
    let detectedLanguage = 'English';
    let targetLanguage = 'English';
    let polishedText = fullText;
    let polishedChinese = null;

    const langMatch = fullText.match(/\[DETECTED_LANGUAGE:\s*(\w+)\]/i);
    if (langMatch) {
        detectedLanguage = langMatch[1];
        polishedText = fullText.replace(/\[DETECTED_LANGUAGE:\s*\w+\]\s*/i, '').trim();

        if (detectedLanguage === 'Chinese' || detectedLanguage === 'English') {
            targetLanguage = 'English';
        } else {
            targetLanguage = detectedLanguage;
        }
    }

    const markerReply = '<<<REPLY>>>';
    const markerZh = '<<<ZH_REVIEW>>>';
    const replyIndex = polishedText.indexOf(markerReply);
    const zhIndex = polishedText.indexOf(markerZh);

    if (replyIndex >= 0 && zhIndex >= 0 && zhIndex > replyIndex) {
        const bodyAfterReply = polishedText.slice(replyIndex + markerReply.length);
        const zhSplitIndex = bodyAfterReply.indexOf(markerZh);
        if (zhSplitIndex >= 0) {
            const replyPart = bodyAfterReply.slice(0, zhSplitIndex).trim();
            const zhPart = bodyAfterReply.slice(zhSplitIndex + markerZh.length).trim();
            polishedText = replyPart;
            polishedChinese = zhPart || null;
        }
    } else if (zhIndex >= 0) {
        polishedChinese = polishedText.slice(zhIndex + markerZh.length).trim() || null;
        polishedText = polishedText.slice(0, zhIndex).replace(markerReply, '').trim();
    } else if (replyIndex >= 0) {
        polishedText = polishedText.slice(replyIndex + markerReply.length).trim();
    }

    if (!polishedChinese && detectedLanguage === 'Chinese') {
        polishedChinese = polishedText || null;
    }

    return {
        polished: polishedText,
        polishedChinese,
        detectedLanguage,
        targetLanguage,
        original: text
    };
}

router.post('/ai/smart-polish-stream', authMiddleware, async (req, res) => {
    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (data) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
        const { text, originalEmail, accountEmail } = req.body;

        // 验证必要参数
        if (!text || typeof text !== 'string' || text.trim() === '') {
            console.error('[Smart Polish Stream] Missing or invalid text parameter');
            sendEvent({ error: '缺少润色文本参数' });
            return res.end();
        }

        if (!originalEmail || typeof originalEmail !== 'object') {
            console.error('[Smart Polish Stream] Missing or invalid originalEmail parameter');
            sendEvent({ error: '缺少原始邮件参数' });
            return res.end();
        }

        console.log(`[Smart Polish Stream] Request from ${req.ip}: text length=${text.length}, accountEmail=${accountEmail}`);

        const polishAssignment = aiConfig.featureAssignment?.polish;

        // 1. 确定主服务商
        let primaryProvider = null;
        let primaryModel = null;

        if (polishAssignment?.providerId) {
            primaryProvider = aiConfig.providers.find(p => p.id === polishAssignment.providerId);
            primaryModel = polishAssignment.model;
        }

        if (!primaryProvider) {
            primaryProvider = aiConfig.providers.find(p => p.isActive);
            primaryModel = primaryProvider?.models?.[0];
        }

        if (!primaryProvider || !primaryProvider.apiKey) {
            sendEvent({ error: '未配置 AI 服务商' });
            return res.end();
        }

        if (!primaryModel) primaryModel = primaryProvider.models?.[0];

        // 2. 确定备用服务商
        let fallbackProvider = null;
        let fallbackModel = null;

        if (polishAssignment?.fallbackProviderId) {
            fallbackProvider = aiConfig.providers.find(p => p.id === polishAssignment.fallbackProviderId);
            fallbackModel = polishAssignment.fallbackModel;
            if (fallbackProvider && !fallbackModel) fallbackModel = fallbackProvider.models?.[0];
        }

        const teamName = getTeamNameFromEmail(accountEmail);

        // 3. 尝试主服务商
        try {
            const fullText = await executeSmartPolishStream(primaryProvider, primaryModel, text, originalEmail, teamName, sendEvent);
            const result = parseSmartPolishStreamResult(fullText, text);
            sendEvent({ done: true, ...result });
            // 记录 Token 消耗（stream 模式用字符估算）
            try {
                const { logTokenUsage } = require('../services/tokenUsageService');
                const estPrompt = Math.ceil((text.length + 500) / 3.5);
                const estCompletion = Math.ceil(fullText.length / 3.5);
                logTokenUsage({
                    feature: 'polish',
                    providerId: primaryProvider.id,
                    model: primaryModel,
                    promptTokens: estPrompt,
                    completionTokens: estCompletion,
                    totalTokens: estPrompt + estCompletion,
                });
            } catch (_e) { /* 埋点失败不影响主流程 */ }
            res.end();
        } catch (primaryErr) {
            // 4. 判断是否需要故障转移
            const canFailover = fallbackProvider && isFailoverError(primaryErr);

            if (!canFailover) {
                console.error(`[Smart Polish Stream] Primary provider failed: ${primaryErr.message}`);
                sendEvent({ error: primaryErr.message || 'Streaming failed' });
                return res.end();
            }

            console.warn(`[Smart Polish Stream] Primary provider failed (${primaryErr.message}), switching to fallback: ${fallbackProvider.name}`);
            sendEvent({ info: '主服务商请求失败，正在切换到备用服务商...' });

            // 5. 尝试备用服务商
            try {
                const fullText = await executeSmartPolishStream(fallbackProvider, fallbackModel, text, originalEmail, teamName, sendEvent);
                const result = parseSmartPolishStreamResult(fullText, text);
                sendEvent({ done: true, ...result, usedFallback: true });
                // 记录备用服务商 Token 消耗
                try {
                    const { logTokenUsage } = require('../services/tokenUsageService');
                    const estPrompt = Math.ceil((text.length + 500) / 3.5);
                    const estCompletion = Math.ceil(fullText.length / 3.5);
                    logTokenUsage({
                        feature: 'polish',
                        providerId: fallbackProvider.id,
                        model: fallbackModel,
                        promptTokens: estPrompt,
                        completionTokens: estCompletion,
                        totalTokens: estPrompt + estCompletion,
                    });
                } catch (_e) { /* 埋点失败不影响主流程 */ }
                res.end();
            } catch (fallbackErr) {
                console.error(`[Smart Polish Stream] Fallback provider also failed: ${fallbackErr.message}`);
                sendEvent({ error: fallbackErr.message || 'Streaming failed' });
                res.end();
            }
        }
    } catch (error) {
        console.error('[Smart Polish Stream] Error:', error);
        sendEvent({ error: error.message || 'Streaming failed' });
        res.end();
    }
});

// OpenAI-compatible translation function
async function translateWithOpenAICompatible(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true) {
    try {
        const endpoint = buildChatCompletionsEndpoint(baseUrl);

        const languageMap = {
            'zh-CN': 'Simplified Chinese',
            'zh-TW': 'Traditional Chinese',
            'en': 'English',
        };

        const targetLangName = languageMap[targetLanguage] || 'Simplified Chinese';

        // Combine system prompt with user message for broader API compatibility
        const prompt = `You are a professional translator. Translate the following text to ${targetLangName}. Only provide the translation, no explanations or additional text.\n\n---\n\nText to translate:\n${text}`;

        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model: model,
                messages: [
                    {
                        role: 'user',
                        content: prompt,
                    },
                ],
                temperature: 0.3,
                ...(sendMaxTokens && { max_tokens: maxTokens }),
            }),
        }, timeoutMs);

        if (!response.ok) {
            const errorText = await response.text();
            let errorMessage = `API request failed: ${response.status}`;

            try {
                const errorJson = JSON.parse(errorText);
                errorMessage = errorJson.error?.message || errorJson.message || errorMessage;
            } catch (e) {
                // If not JSON, use status text
                errorMessage = `${errorMessage} - ${errorText.slice(0, 100)}`;
            }

            throw new Error(errorMessage);
        }

        const data = await response.json();
        const content = extractTextFromResponse(data);

        if (!content) {
            console.error('[Translation API] Invalid response format:', JSON.stringify(data).slice(0, 500));
            throw new Error('Invalid response format from API');
        }

        return content;
    } catch (error) {
        console.error('[Translation API] Error:', error);
        throw error;
    }
}

// OpenAI-compatible polish function
async function polishWithOpenAICompatible(text, baseUrl, apiKey, model, style) {
    try {
        const endpoint = buildChatCompletionsEndpoint(baseUrl);

        let systemPrompt = 'You are an expert email editor. ';
        switch (style) {
            case 'professional':
                systemPrompt += 'Rewrite the email draft to be more professional, formal, and polite. Maintain the original meaning but improve clarity and tone.';
                break;
            case 'friendly':
                systemPrompt += 'Rewrite the email draft to be warm, friendly, and approachable, while still maintaining professionalism.';
                break;
            case 'concise':
                systemPrompt += 'Rewrite the email draft to be concise and direct. Remove unnecessary fluff and get straight to the point.';
                break;
            default:
                systemPrompt += 'Rewrite the email draft to improve clarity and grammar.';
        }
        systemPrompt += ' Output ONLY the rewritten text. Do not include quotes or conversational filler.';

        // Combine system prompt with user message for broader API compatibility
        const prompt = `${systemPrompt}\n\n---\n\nEmail draft to rewrite:\n${text}`;

        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model: model,
                messages: [
                    {
                        role: 'user',
                        content: prompt,
                    },
                ],
                temperature: 0.5,
            }),
        });

        if (!response.ok) {
            const errorText = await response.text();
            let errorMessage = `API request failed: ${response.status}`;
            try {
                const errorJson = JSON.parse(errorText);
                errorMessage = errorJson.error?.message || errorJson.message || errorMessage;
            } catch (e) {
                errorMessage = `${errorMessage} - ${errorText.slice(0, 100)}`;
            }
            throw new Error(errorMessage);
        }

        const data = await response.json();
        const content = extractTextFromResponse(data);
        if (!content) {
            throw new Error('Invalid response format from API');
        }
        return content;
    } catch (error) {
        console.error('[Polish API] Error:', error);
        throw error;
    }
}

// Smart Polish function - Detects language and formats professional business email
async function smartPolishWithOpenAICompatible(userInput, originalEmail, baseUrl, apiKey, model, teamName = 'The Support Team', options = {}) {
    try {
        const endpoint = buildChatCompletionsEndpoint(baseUrl);
        const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_AI_TIMEOUT_MS;
        const sendMaxTokens = options.sendMaxTokens !== false;
        const maxTokens = Number.isFinite(options.maxTokens) ? options.maxTokens : 4096;

        // Extract original email information
        const fromName = originalEmail?.fromName || originalEmail?.from || 'there';
        const originalBody = originalEmail?.body || '';
        const originalSubject = originalEmail?.subject || '';

        const systemPrompt = buildSmartPolishSystemPrompt({
            teamName,
            fromName,
            originalSubject,
            originalBodySnippet: originalBody.substring(0, 200),
        });

        const fullPrompt = `${systemPrompt}\n\n---\n\nUser draft (Chinese):\n${String(userInput || '')}`;

        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model: model,
                messages: [
                    {
                        role: 'user',
                        content: fullPrompt,
                    },
                ],
                temperature: 0.4,
                ...(sendMaxTokens && { max_tokens: maxTokens }),
            }),
        }, timeoutMs);

        if (!response.ok) {
            const errorText = await response.text();
            let errorMessage = `API request failed: ${response.status}`;
            try {
                const errorJson = JSON.parse(errorText);
                errorMessage = errorJson.error?.message || errorJson.message || errorMessage;
            } catch (e) {
                errorMessage = `${errorMessage} - ${errorText.slice(0, 100)}`;
            }
            throw new Error(errorMessage);
        }

        const data = await response.json();
        let polishedText = extractTextFromResponse(data);
        if (!polishedText) {
            throw new Error('Invalid response format from API');
        }

        // Parse detected language from the response
        let detectedLanguage = 'English';
        let targetLanguage = 'English';

        const langMatch = polishedText.match(/\[DETECTED_LANGUAGE:\s*(\w+)\]/i);
        if (langMatch) {
            detectedLanguage = langMatch[1];
            // Determine target language based on rules
            if (detectedLanguage === 'Chinese' || detectedLanguage === 'English') {
                targetLanguage = 'English';
            } else {
                targetLanguage = detectedLanguage;
            }
            // Remove the language tag from output
            polishedText = polishedText.replace(/\[DETECTED_LANGUAGE:\s*\w+\]\s*/i, '').trim();
        }

        const markerReply = '<<<REPLY>>>';
        const markerZh = '<<<ZH_REVIEW>>>';
        let polishedChinese = null;

        const replyIndex = polishedText.indexOf(markerReply);
        const zhIndex = polishedText.indexOf(markerZh);

        if (replyIndex >= 0 && zhIndex >= 0 && zhIndex > replyIndex) {
            const bodyAfterReply = polishedText.slice(replyIndex + markerReply.length);
            const zhSplitIndex = bodyAfterReply.indexOf(markerZh);
            if (zhSplitIndex >= 0) {
                const replyPart = bodyAfterReply.slice(0, zhSplitIndex).trim();
                const zhPart = bodyAfterReply.slice(zhSplitIndex + markerZh.length).trim();
                polishedText = replyPart;
                polishedChinese = zhPart || null;
            }
        } else if (zhIndex >= 0) {
            polishedChinese = polishedText.slice(zhIndex + markerZh.length).trim() || null;
            polishedText = polishedText.slice(0, zhIndex).replace(markerReply, '').trim();
        } else if (replyIndex >= 0) {
            polishedText = polishedText.slice(replyIndex + markerReply.length).trim();
        }

        if (!polishedChinese && detectedLanguage === 'Chinese') {
            polishedChinese = polishedText || null;
        }

        return {
            polished: polishedText,
            polishedChinese,
            detectedLanguage: detectedLanguage,
            targetLanguage: targetLanguage,
            original: userInput
        };
    } catch (error) {
        console.error('[Smart Polish API] Error:', error);
        throw error;
    }
}

// ============================================
// Chat API with Gemini Function Calling
// ============================================

const { TOOL_DECLARATIONS, executeTool } = require('../services/chatTools');
// Note: authMiddleware and roleMiddleware imported at top of file

/**
 * POST /api/ai/chat
 * AI 对话接口，支持 OpenAI 兼容格式和 Gemini 原生 Function Calling
 */
router.post('/chat', authMiddleware, async (req, res) => {
    try {
        const { messages, model, providerId, enableTools = true } = req.body;

        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({ error: '消息不能为空' });
        }

        // 获取 provider 配置
        let provider;
        if (providerId) {
            provider = aiConfig.providers.find(p => p.id === providerId);
        }
        if (!provider) {
            provider = aiConfig.providers.find(p => p.isActive) || aiConfig.providers[0];
        }

        if (!provider) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }

        if (!provider.apiKey) {
            return res.status(400).json({ error: 'API Key 未配置' });
        }

        const selectedModel = model || provider.models?.[0] || 'gemini-2.0-flash';
        const baseUrl = resolveBaseUrl(provider.baseUrl);
        const timeoutMs = Number.isFinite(provider.timeoutMs) ? provider.timeoutMs : DEFAULT_AI_TIMEOUT_MS;

        // 判断是否使用 Gemini 原生 API
        // 只有 Google 官方 API (generativelanguage.googleapis.com) 才使用原生格式
        const isGeminiNative = selectedModel.toLowerCase().includes('gemini') &&
            baseUrl.includes('generativelanguage.googleapis.com');

        // 判断是否是 Gemini 模型通过反代（需要使用提示词模拟 Function Calling）
        const isGeminiProxy = selectedModel.toLowerCase().includes('gemini') &&
            !isGeminiNative && enableTools;

        console.log(`[Chat] Provider: ${provider.name}, Model: ${selectedModel}, Gemini Native: ${isGeminiNative}, Gemini Proxy: ${isGeminiProxy}, Tools: ${enableTools}`);

        let responseText = '';
        let toolCalls = [];

        if (isGeminiNative) {
            // ==========================================
            // Gemini 原生 API 格式
            // ==========================================
            const result = await handleGeminiChat({
                messages,
                model: selectedModel,
                baseUrl,
                apiKey: provider.apiKey,
                enableTools,
                timeoutMs
            });
            responseText = result.responseText;
            toolCalls = result.toolCalls;
        } else if (isGeminiProxy) {
            // ==========================================
            // Gemini 反代 - 使用提示词模拟 Function Calling
            // ==========================================
            const result = await handlePromptBasedFunctionCalling({
                messages,
                model: selectedModel,
                baseUrl,
                apiKey: provider.apiKey,
                timeoutMs,
                sendMaxTokens: provider.sendMaxTokens !== false,
                maxTokens: provider.maxTokens || 4096
            });
            responseText = result.responseText;
            toolCalls = result.toolCalls;
        } else {
            // ==========================================
            // OpenAI 兼容格式（支持原生 Function Calling）
            // ==========================================
            const result = await handleOpenAICompatibleChat({
                messages,
                model: selectedModel,
                baseUrl,
                apiKey: provider.apiKey,
                enableTools,
                timeoutMs,
                sendMaxTokens: provider.sendMaxTokens !== false,
                maxTokens: provider.maxTokens || 4096
            });
            responseText = result.responseText;
            toolCalls = result.toolCalls;
        }

        console.log(`[Chat] Response generated, tool calls: ${toolCalls.length}, text length: ${responseText.length}`);

        // 记录 token 消耗
        const allMsgText = messages.map(m => String(m.content || '')).join(' ');
        const promptEst = estimateTokens(allMsgText);
        const completionEst = estimateTokens(responseText);
        logTokenUsage({
            feature: 'chat',
            providerId: provider.id || provider.name,
            model: selectedModel,
            promptTokens: promptEst,
            completionTokens: completionEst,
            totalTokens: promptEst + completionEst,
        });

        res.json({
            response: responseText,
            model: selectedModel,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined
        });

    } catch (error) {
        console.error('[Chat] Error:', error);
        res.status(500).json({
            error: error.message || 'Chat 请求失败',
            detail: error.cause?.message
        });
    }
});

/**
 * Gemini 原生 API 调用（支持 Function Calling）
 */
async function handleGeminiChat({ messages, model, baseUrl, apiKey, enableTools, timeoutMs }) {
    // 构建 Gemini generateContent 端点
    // 支持格式: baseUrl/models/{model}:generateContent 或 baseUrl/v1/models/{model}:generateContent
    let endpoint;
    if (baseUrl.includes('/v1/') || baseUrl.endsWith('/v1')) {
        endpoint = `${baseUrl.replace(/\/$/, '')}/models/${model}:generateContent`;
    } else {
        endpoint = `${baseUrl.replace(/\/$/, '')}/v1/models/${model}:generateContent`;
    }

    console.log(`[Chat Gemini] Endpoint: ${endpoint}`);

    // 系统指令
    const systemInstruction = `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。
当用户询问数据相关问题时，你应该调用提供的工具来获取实时数据，然后基于数据回答问题。
请用简洁、专业的中文回答问题。如果需要展示数据，请使用清晰的格式（如表格、列表等）。
当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`;

    // 转换消息格式为 Gemini 格式
    const contents = messages.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
    }));

    // 构建请求体
    const requestBody = {
        contents,
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 4096
        }
    };

    // 添加工具定义（Gemini 格式）
    if (enableTools && TOOL_DECLARATIONS.length > 0) {
        requestBody.tools = [{
            functionDeclarations: TOOL_DECLARATIONS.map(tool => ({
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters
            }))
        }];
    }

    let toolCalls = [];
    let maxIterations = 5;
    let iteration = 0;

    while (iteration < maxIterations) {
        iteration++;

        console.log(`[Chat Gemini] Iteration ${iteration}, contents length: ${requestBody.contents.length}`);

        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey
            },
            body: JSON.stringify(requestBody)
        }, timeoutMs);

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`[Chat Gemini] API error: ${response.status}`, errorText);
            throw new Error(`Gemini API 请求失败: ${response.status} - ${errorText.slice(0, 100)}`);
        }

        const data = await response.json();
        const candidate = data.candidates?.[0];

        if (!candidate) {
            console.warn(`[Chat Gemini] No candidate in response`);
            break;
        }

        const content = candidate.content;
        const parts = content?.parts || [];

        // 检查是否有 function call
        const functionCallParts = parts.filter(p => p.functionCall);

        if (functionCallParts.length > 0) {
            console.log(`[Chat Gemini] Function calls detected:`, functionCallParts.map(p => p.functionCall.name));

            // 执行所有函数调用
            const functionResponses = [];

            for (const part of functionCallParts) {
                const fc = part.functionCall;
                const toolResult = await executeTool(fc.name, fc.args || {});

                toolCalls.push({
                    name: fc.name,
                    arguments: fc.args || {},
                    result: toolResult
                });

                functionResponses.push({
                    functionResponse: {
                        name: fc.name,
                        response: toolResult
                    }
                });
            }

            // 将模型的 function call 响应和我们的 function response 添加到 contents
            requestBody.contents.push({
                role: 'model',
                parts: functionCallParts
            });
            requestBody.contents.push({
                role: 'user',
                parts: functionResponses
            });

            // 继续循环以获取最终回答
        } else {
            // 没有 function call，提取文本响应
            const textParts = parts.filter(p => p.text);
            const responseText = textParts.map(p => p.text).join('');
            return { responseText, toolCalls };
        }
    }

    // 如果循环结束还没返回，返回空响应
    return { responseText: '', toolCalls };
}

/**
 * OpenAI 兼容 API 调用（支持 Function Calling）
 */
async function handleOpenAICompatibleChat({ messages, model, baseUrl, apiKey, enableTools, timeoutMs, sendMaxTokens, maxTokens }) {
    const endpoint = buildChatCompletionsEndpoint(baseUrl);

    // 系统提示
    const systemPrompt = {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。
当用户询问数据相关问题时，你应该调用提供的工具来获取实时数据，然后基于数据回答问题。
请用简洁、专业的中文回答问题。如果需要展示数据，请使用清晰的格式（如表格、列表等）。
当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };

    // 转换消息格式
    const formattedMessages = messages.map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content
    }));

    // 构建请求体
    const requestBody = {
        model,
        messages: [systemPrompt, ...formattedMessages],
        temperature: 0.7
    };

    // 添加工具
    if (enableTools && TOOL_DECLARATIONS.length > 0) {
        requestBody.tools = TOOL_DECLARATIONS.map(tool => ({
            type: 'function',
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters
            }
        }));
        requestBody.tool_choice = 'auto';
    }

    if (sendMaxTokens) {
        requestBody.max_tokens = maxTokens;
    }

    let toolCalls = [];
    let maxIterations = 5;
    let iteration = 0;

    while (iteration < maxIterations) {
        iteration++;

        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify(requestBody)
        }, timeoutMs);

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`[Chat OpenAI] API error: ${response.status}`, errorText);
            throw new Error(`OpenAI API 请求失败: ${response.status}`);
        }

        const data = await response.json();
        const message = data.choices?.[0]?.message;

        if (!message) {
            // 可能是 Gemini 格式的响应
            const responseText = extractTextFromResponse(data) || '';
            return { responseText, toolCalls };
        }

        // 检查工具调用
        if (message.tool_calls && message.tool_calls.length > 0) {
            console.log(`[Chat OpenAI] Tool calls detected:`, message.tool_calls.map(tc => tc.function?.name));

            const toolResults = [];

            for (const toolCall of message.tool_calls) {
                const toolName = toolCall.function?.name;
                let toolArgs = {};

                try {
                    toolArgs = JSON.parse(toolCall.function?.arguments || '{}');
                } catch (e) {
                    console.warn(`[Chat OpenAI] Failed to parse tool arguments`);
                }

                const toolResult = await executeTool(toolName, toolArgs);

                toolCalls.push({
                    name: toolName,
                    arguments: toolArgs,
                    result: toolResult
                });

                toolResults.push({
                    tool_call_id: toolCall.id,
                    role: 'tool',
                    content: JSON.stringify(toolResult)
                });
            }

            // 更新消息
            requestBody.messages = [
                ...requestBody.messages,
                message,
                ...toolResults
            ];
        } else {
            // 没有工具调用，返回文本响应
            return { responseText: message.content || '', toolCalls };
        }
    }

    return { responseText: '', toolCalls };
}

/**
 * 基于提示词的 Function Calling 模拟
 * 用于不支持原生 Function Calling 的 API（如部分反代）
 */
async function handlePromptBasedFunctionCalling({ messages, model, baseUrl, apiKey, timeoutMs, sendMaxTokens, maxTokens }) {
    const endpoint = buildChatCompletionsEndpoint(baseUrl);

    // 构建工具描述
    const toolDescriptions = TOOL_DECLARATIONS.map(tool => {
        const paramsDesc = tool.parameters?.properties
            ? Object.entries(tool.parameters.properties).map(([key, val]) =>
                `  - ${key}: ${val.description}${val.enum ? ` (可选值: ${val.enum.join(', ')})` : ''}`
            ).join('\n')
            : '  (无参数)';
        return `### ${tool.name}\n${tool.description}\n参数:\n${paramsDesc}`;
    }).join('\n\n');

    // 系统提示 - 包含工具定义和调用格式说明
    const systemPrompt = {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。

## 可用工具
你可以调用以下工具来获取实时数据：

${toolDescriptions}

## 工具调用格式
当你需要调用工具时，请输出以下 JSON 格式（必须是有效的 JSON）：
\`\`\`json
{"tool_call": {"name": "工具名称", "arguments": {参数对象}}}
\`\`\`

例如查询今日工单：
\`\`\`json
{"tool_call": {"name": "get_ticket_list", "arguments": {"startDate": "2025-12-22", "endDate": "2025-12-22"}}}
\`\`\`

## 重要规则
1. 当用户询问数据相关问题时，必须先调用工具获取数据
2. 每次只输出一个工具调用，等待工具返回结果后再继续
3. 收到工具结果后，基于数据用中文回答用户问题
4. 使用清晰的格式展示数据（表格、列表等）

当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };

    // 转换消息格式
    const formattedMessages = messages.map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content
    }));

    let allMessages = [systemPrompt, ...formattedMessages];
    let toolCalls = [];
    let maxIterations = 5;
    let iteration = 0;

    while (iteration < maxIterations) {
        iteration++;

        const requestBody = {
            model,
            messages: allMessages,
            temperature: 0.7
        };

        if (sendMaxTokens) {
            requestBody.max_tokens = maxTokens;
        }

        console.log(`[Chat Prompt-FC] Iteration ${iteration}, messages: ${allMessages.length}`);

        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify(requestBody)
        }, timeoutMs);

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`[Chat Prompt-FC] API error: ${response.status}`, errorText);
            throw new Error(`API 请求失败: ${response.status}`);
        }

        const data = await response.json();
        let responseText = extractTextFromResponse(data) || '';

        console.log(`[Chat Prompt-FC] Response preview: ${responseText.substring(0, 200)}...`);

        // 检测是否有工具调用请求
        const toolCallMatch = responseText.match(/```json\s*\n?\s*(\{"tool_call"[\s\S]*?\})\s*\n?\s*```/);

        if (toolCallMatch) {
            try {
                const toolCallJson = JSON.parse(toolCallMatch[1]);
                const toolName = toolCallJson.tool_call?.name;
                const toolArgs = toolCallJson.tool_call?.arguments || {};

                console.log(`[Chat Prompt-FC] Tool call detected: ${toolName}`, toolArgs);

                // 执行工具
                const toolResult = await executeTool(toolName, toolArgs);

                toolCalls.push({
                    name: toolName,
                    arguments: toolArgs,
                    result: toolResult
                });

                // 将 AI 响应和工具结果添加到消息历史
                allMessages.push({
                    role: 'assistant',
                    content: responseText
                });
                allMessages.push({
                    role: 'user',
                    content: `工具 ${toolName} 的执行结果：\n\`\`\`json\n${JSON.stringify(toolResult, null, 2)}\n\`\`\`\n\n请根据以上数据回答用户的问题。`
                });

                // 继续循环获取最终回答
            } catch (e) {
                console.warn(`[Chat Prompt-FC] Failed to parse tool call:`, e.message);
                // 解析失败，直接返回响应
                return { responseText, toolCalls };
            }
        } else {
            // 没有工具调用，返回最终响应
            return { responseText, toolCalls };
        }
    }

    return { responseText: '', toolCalls };
}

/**
 * POST /api/chat/stream
 * 流式 AI 对话接口 (SSE)
 */
router.post('/chat/stream', authMiddleware, async (req, res) => {
    try {
        const { messages, model, providerId, enableTools = true } = req.body;

        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({ error: '消息不能为空' });
        }

        // 获取 provider 配置
        let provider;
        if (providerId) {
            provider = aiConfig.providers.find(p => p.id === providerId);
        }
        if (!provider) {
            provider = aiConfig.providers.find(p => p.isActive) || aiConfig.providers[0];
        }

        if (!provider) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }

        const selectedModel = model || provider.models?.[0] || 'gpt-3.5-turbo';
        const baseUrl = resolveBaseUrl(provider.baseUrl);
        const isGeminiProxy = selectedModel.toLowerCase().includes('gemini');

        console.log(`[Chat Stream] Provider: ${provider.name}, Model: ${selectedModel}, Tools: ${enableTools}`);

        // 设置 SSE 响应头
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');

        // 辅助函数：发送 SSE 事件
        const sendEvent = (event, data) => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        // 构建请求体
        const endpoint = buildChatCompletionsEndpoint(baseUrl);

        const systemPrompt = isGeminiProxy && enableTools
            ? buildPromptBasedFCSystemPrompt()
            : buildNormalSystemPrompt();

        const formattedMessages = messages.map(m => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content
        }));

        let allMessages = [systemPrompt, ...formattedMessages];
        let toolCalls = [];
        let fullContent = '';
        let maxIterations = 10; // Allow more tool call rounds
        let iteration = 0;

        while (iteration < maxIterations) {
            iteration++;

            const requestBody = {
                model: selectedModel,
                messages: allMessages,
                temperature: 0.7,
                stream: true
            };

            // 非 Gemini 反代且启用工具时，添加原生 tools
            if (!isGeminiProxy && enableTools && TOOL_DECLARATIONS.length > 0) {
                requestBody.tools = TOOL_DECLARATIONS.map(tool => ({
                    type: 'function',
                    function: {
                        name: tool.name,
                        description: tool.description,
                        parameters: tool.parameters
                    }
                }));
                requestBody.tool_choice = 'auto';
            }

            if (provider.sendMaxTokens !== false) {
                requestBody.max_tokens = provider.maxTokens || 4096;
            }

            console.log(`[Chat Stream] Iteration ${iteration}, streaming request...`);

            const response = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${provider.apiKey}`
                },
                body: JSON.stringify(requestBody)
            });

            if (!response.ok) {
                const errorText = await response.text();
                console.error(`[Chat Stream] API error: ${response.status}`, errorText);
                sendEvent('error', { error: `API 请求失败: ${response.status}` });
                res.end();
                return;
            }

            // 处理流式响应
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let currentContent = '';
            let currentToolCalls = [];

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                for (const line of lines) {
                    if (line.startsWith('data: ')) {
                        const data = line.slice(6);
                        if (data === '[DONE]') continue;

                        try {
                            const parsed = JSON.parse(data);
                            const delta = parsed.choices?.[0]?.delta;

                            if (delta?.content) {
                                currentContent += delta.content;
                                fullContent += delta.content;
                                sendEvent('content', { content: delta.content });
                            }

                            // 处理工具调用 (OpenAI 格式)
                            if (delta?.tool_calls) {
                                for (const tc of delta.tool_calls) {
                                    const idx = tc.index || 0;
                                    if (!currentToolCalls[idx]) {
                                        currentToolCalls[idx] = { id: tc.id, function: { name: '', arguments: '' } };
                                    }
                                    if (tc.function?.name) {
                                        currentToolCalls[idx].function.name += tc.function.name;
                                    }
                                    if (tc.function?.arguments) {
                                        currentToolCalls[idx].function.arguments += tc.function.arguments;
                                    }
                                }
                            }
                        } catch (e) {
                            // 忽略解析错误
                        }
                    }
                }
            }

            // 检查是否有工具调用
            if (currentToolCalls.length > 0) {
                // 原生 Function Calling
                console.log(`[Chat Stream] Native FC: ${currentToolCalls.length} tool calls detected`);
                sendEvent('tool_start', { count: currentToolCalls.length });

                const toolResults = [];
                for (const tc of currentToolCalls) {
                    let args = {};
                    try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) { }

                    const result = await executeTool(tc.function.name, args);
                    toolCalls.push({ name: tc.function.name, arguments: args, result });
                    sendEvent('tool_result', { name: tc.function.name, result });

                    toolResults.push({
                        tool_call_id: tc.id,
                        role: 'tool',
                        content: JSON.stringify(result)
                    });
                }

                // 更新消息继续对话 - 格式化 tool_calls 为 OpenAI 标准格式
                const formattedToolCalls = currentToolCalls.map(tc => ({
                    id: tc.id,
                    type: 'function',
                    function: {
                        name: tc.function.name,
                        arguments: tc.function.arguments
                    }
                }));

                allMessages.push({
                    role: 'assistant',
                    content: currentContent || null,
                    tool_calls: formattedToolCalls
                });
                allMessages.push(...toolResults);

                // 告知前端清空累积内容，准备接收新的 AI 回复
                console.log(`[Chat Stream] Sending clear_content event, continuing to iteration ${iteration + 1}`);
                sendEvent('clear_content', { type: 'clear_content', iteration: iteration + 1 });
                fullContent = '';
                continue;
            }

            // 检查提示词模拟的工具调用
            if (isGeminiProxy && enableTools) {
                const toolCallMatch = currentContent.match(/```json\s*\n?\s*(\{"tool_call"[\s\S]*?\})\s*\n?\s*```/);
                if (toolCallMatch) {
                    try {
                        const toolCallJson = JSON.parse(toolCallMatch[1]);
                        const toolName = toolCallJson.tool_call?.name;
                        const toolArgs = toolCallJson.tool_call?.arguments || {};

                        sendEvent('tool_start', { count: 1 });

                        const result = await executeTool(toolName, toolArgs);
                        toolCalls.push({ name: toolName, arguments: toolArgs, result });
                        sendEvent('tool_result', { name: toolName, result });

                        allMessages.push({ role: 'assistant', content: currentContent });
                        allMessages.push({
                            role: 'user',
                            content: `工具 ${toolName} 的执行结果：\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n\n请根据以上数据回答用户的问题。`
                        });

                        // 告知前端清空累积内容，准备接收新的 AI 回复
                        sendEvent('clear_content', { type: 'clear_content', iteration: iteration + 1 });
                        fullContent = '';
                        continue;
                    } catch (e) {
                        // 解析失败，当作普通响应
                    }
                }
            }

            // 没有工具调用，结束循环
            console.log(`[Chat Stream] Iteration ${iteration} complete, no more tool calls. Final content length: ${fullContent.length}`);
            break;
        }

        // 发送完成事件
        sendEvent('done', {
            model: selectedModel,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined
        });
        res.end();

    } catch (error) {
        console.error('[Chat Stream] Error:', error);
        try {
            res.write(`event: error\ndata: ${JSON.stringify({ error: error.message })}\n\n`);
            res.end();
        } catch (e) {
            // 响应已关闭
        }
    }
});

// 辅助函数：构建普通系统提示
function buildNormalSystemPrompt() {
    return {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。
当用户询问数据相关问题时，你应该调用提供的工具来获取实时数据，然后基于数据回答问题。
请用简洁、专业的中文回答问题。

## 图表输出格式（重要！必须遵守！）
当返回的数据包含多个项目的数值对比时，**必须**使用以下图表格式输出，禁止使用 Markdown 表格：

:::chart
{"type":"bar","title":"图表标题","data":[{"name":"项目1","value":10},{"name":"项目2","value":20}]}
:::

支持的图表类型：
- bar: 柱状图（默认），适合对比数据、排名、工作量统计
- line: 折线图，适合时间趋势
- pie: 饼图，适合占比分布

**必须使用图表的场景**：
- 客服/用户工作量统计 → bar 柱状图
- 问题类型/分类统计 → pie 饼图
- 日期趋势数据 → line 折线图
- 包含"统计"、"分布"、"趋势"、"对比"关键词的查询

只有当数据只有1-2项且用户明确要求文字说明时，才使用纯文字回复。

当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };
}

// 辅助函数：构建提示词模拟 FC 的系统提示
function buildPromptBasedFCSystemPrompt() {
    const toolDescriptions = TOOL_DECLARATIONS.map(tool => {
        const paramsDesc = tool.parameters?.properties
            ? Object.entries(tool.parameters.properties).map(([key, val]) =>
                `  - ${key}: ${val.description}${val.enum ? ` (可选值: ${val.enum.join(', ')})` : ''}`
            ).join('\n')
            : '  (无参数)';
        return `### ${tool.name}\n${tool.description}\n参数:\n${paramsDesc}`;
    }).join('\n\n');

    return {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。

## 可用工具
${toolDescriptions}

## 工具调用格式
当你需要调用工具时，请输出以下 JSON 格式：
\`\`\`json
{"tool_call": {"name": "工具名称", "arguments": {参数对象}}}
\`\`\`

## 图表输出格式（重要！必须遵守！）
当返回的数据包含多个项目的数值对比时，**必须**使用以下图表格式，禁止使用 Markdown 表格：

:::chart
{"type":"bar","title":"图表标题","data":[{"name":"项目1","value":10},{"name":"项目2","value":20}]}
:::

图表类型：bar(柱状图-默认), line(折线图), pie(饼图)

**必须使用图表**：工作量统计→bar，分类统计→pie，趋势→line

## 规则
1. 查询数据相关问题必须先调用工具
2. 每次只输出一个工具调用
3. 收到工具结果后基于数据回答问题
4. 统计类数据必须使用图表格式输出

当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };
}

/**
 * GET /api/ai/chat/tools
 * 获取可用工具列表（供前端显示）
 */
router.get('/chat/tools', authMiddleware, (req, res) => {
    res.json({
        tools: TOOL_DECLARATIONS.map(t => ({
            name: t.name,
            description: t.description
        }))
    });
});

/**
 * GET /api/ai/spam-logs
 * 获取真实的垃圾邮件过滤记录 (超级管理员 + 支持组)
 */
router.get('/ai/spam-logs', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_VIEW), async (req, res) => {
    try {
        const { Email } = require('../models');
        const { Op } = require('sequelize');

        const limit = parseInt(req.query.limit) || 50;

        // 查询已分析的邮件，按分析时间倒序
        const emails = await Email.findAll({
            where: {
                spamAnalyzed: true,
                spamAnalysisResult: { [Op.ne]: null }
            },
            attributes: ['id', 'from', 'subject', 'folder', 'receivedAt', 'spamAnalysisResult'],
            order: [['receivedAt', 'DESC']],
            limit: limit
        });

        // 格式化返回数据
        const logs = emails.map(email => {
            const result = email.spamAnalysisResult || {};
            const receivedAt = new Date(email.receivedAt);

            return {
                id: email.id,
                time: receivedAt.toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }),
                date: receivedAt.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' }),
                sender: email.from,
                subject: email.subject || '(无主题)',
                isSpam: !result.isLegitimate,
                confidence: result.confidence || 0,
                reason: result.reason || '',
                action: result.isLegitimate ? '已救回' : '确认垃圾',
                folder: email.folder,
                model: result.model || '',
                analyzedAt: result.analyzedAt || ''
            };
        });

        // 统计 - 查询实际总数
        const totalCount = await Email.count({
            where: {
                spamAnalyzed: true,
                spamAnalysisResult: { [Op.ne]: null }
            }
        });

        const stats = {
            total: totalCount,
            displayed: logs.length,
            blocked: logs.filter(l => l.isSpam).length,
            passed: logs.filter(l => !l.isSpam).length
        };

        res.json({ logs, stats });

    } catch (error) {
        console.error('[AI] Error fetching spam logs:', error);
        res.status(500).json({ error: 'Failed to fetch spam logs', message: error.message });
    }
});

/**
 * POST /api/ai/run-spam-filter
 * 手动触发 AI 垃圾邮件分析 (超级管理员 + 支持组)
 */
router.post('/ai/run-spam-filter', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), async (req, res) => {
    try {
        console.log('[AI] Manual spam filter triggered');

        // 动态导入 spamFilter 服务
        const spamFilter = require('../services/spamFilter');

        // 返回响应先，让前端知道任务已开始
        res.json({
            success: true,
            message: '垃圾邮件分析已启动，请稍等...',
            status: 'started'
        });

        // 异步执行分析（不阻塞响应）
        spamFilter.processAllAccounts().then(() => {
            console.log('[AI] Manual spam filter completed');
        }).catch(err => {
            console.error('[AI] Manual spam filter error:', err);
        });

    } catch (error) {
        console.error('[AI] Error starting spam filter:', error);
        res.status(500).json({ error: 'Failed to start spam filter', message: error.message });
    }
});

/**
 * GET /api/ai/run-spam-filter-stream
 * SSE 端点：实时流式推送垃圾邮件分析进度 (超级管理员 + 支持组)
 */
router.get('/ai/run-spam-filter-stream', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), async (req, res) => {
    console.log('[AI] SSE spam filter stream started');

    // 设置 SSE 响应头
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // 禁用 Nginx 缓冲

    // 发送事件的辅助函数
    const sendEvent = (eventType, data) => {
        res.write(`event: ${eventType}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
        const spamFilter = require('../services/spamFilter');

        // 先获取待分析总数
        const totalPending = await spamFilter.getPendingSpamCount();

        if (totalPending === 0) {
            sendEvent('complete', {
                analyzed: 0,
                moved: 0,
                total: 0,
                message: '无待分析的垃圾邮件'
            });
            res.end();
            return;
        }

        // 发送开始事件
        sendEvent('start', { total: totalPending });

        // 执行带进度回调的分析
        const result = await spamFilter.processAllAccountsWithProgress((progress) => {
            sendEvent('progress', {
                current: progress.current,
                total: progress.total,
                email: {
                    id: progress.email?.id,
                    subject: progress.email?.subject?.substring(0, 50),
                    sender: progress.email?.sender,
                    isSpam: progress.email?.isSpam,
                    wasMoved: progress.email?.wasMoved
                }
            });
        });

        // 发送完成事件
        sendEvent('complete', {
            analyzed: result.analyzed,
            moved: result.moved,
            total: result.total,
            message: `分析完成：处理了 ${result.analyzed} 封邮件`
        });

    } catch (error) {
        console.error('[AI] SSE spam filter error:', error);
        sendEvent('error', { message: error.message });
    } finally {
        res.end();
    }
});

// Export router and translation-related functions for use by translationService module
module.exports = router;

// Expose functions for translationService to use
module.exports.getAiConfig = () => aiConfig;
module.exports.translateWithOpenAICompatible = translateWithOpenAICompatible;
module.exports.translateStructureWithOpenAICompatible = translateStructureWithOpenAICompatible;
module.exports.translateByParagraphsWithOpenAICompatible = translateByParagraphsWithOpenAICompatible;
module.exports.resolveBaseUrl = resolveBaseUrl;
module.exports.buildChatCompletionsEndpoint = buildChatCompletionsEndpoint;
module.exports._internal = { buildTranslationCacheKey, hasTranslationErrorSegments };
