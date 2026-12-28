/**
 * Translation Service Module
 * 
 * 提供统一的翻译服务接口，供 HTTP 路由和后台服务（如 TranslationPreloader）使用。
 * 这避免了后台服务需要通过 HTTP 调用受保护的 API 端点。
 */

const { translationFormatError, translateStructureWithOpenAICompatible,
    translateByParagraphsWithOpenAICompatible } = require('./aiTranslationClient');
const { TranslationCache, Email, MailAccount } = require('../models');
const { getEmailTextForTranslation, stripHtml, getTranslationInput, parseCachedTranslation,
    isMainlyChinese, hasTranslationErrorSegments } = require('../utils/translationText');
const {
    buildTranslationCacheKey,
    hashTranslationText,
    isValidTranslationPayload,
} = require('../utils/translationReuse');
const { startUsage } = require('./tokenUsageService');
const workloadScheduler = require('./workloadScheduler');
const { assertMailAccountOperational } = require('./mailAccountLifecycleService');

const DEFAULT_TRANSLATION_CACHE_TTL_DAYS = 45;
const DEFAULT_TRANSLATION_CACHE_TTL_MS = DEFAULT_TRANSLATION_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;

let translationProviderClient = null;

/**
 * 获取翻译功能的主/备用服务商配置
 * @returns {{primary: {provider, model}, fallback: {provider, model}|null}}
 */
function getProviderConfig() {
    const aiConfig = getAiConfig();
    const assignment = aiConfig.featureAssignment?.translation;

    // 主服务商
    let primaryProvider = null;
    let primaryModel = null;

    if (assignment?.providerId) {
        primaryProvider = aiConfig.providers.find(p => p.id === assignment.providerId);
        primaryModel = assignment.model;
    }

    if (!primaryProvider) {
        primaryProvider = aiConfig.providers.find(p => p.isActive);
        primaryModel = primaryProvider?.models?.[0];
    }

    // 备用服务商
    let fallbackProvider = null;
    let fallbackModel = null;

    if (assignment?.fallbackProviderId) {
        fallbackProvider = aiConfig.providers.find(p => p.id === assignment.fallbackProviderId);
        fallbackModel = assignment.fallbackModel;

        if (fallbackProvider && !fallbackModel) {
            fallbackModel = fallbackProvider.models?.[0];
        }
    }

    return {
        primary: { provider: primaryProvider, model: primaryModel },
        fallback: fallbackProvider ? { provider: fallbackProvider, model: fallbackModel } : null,
        targetLanguage: aiConfig.targetLanguage || 'zh-CN',
    };
}

/**
 * 配置翻译 provider 客户端。
 * 路由层只注册明确的 provider 函数，服务层不再接收整个 Express router。
 */
function configureTranslationProvider(client) {
    const required = [
        'getAiConfig',
        'translateWithOpenAICompatible',
        'translateStructureWithOpenAICompatible',
        'translateByParagraphsWithOpenAICompatible',
        'resolveBaseUrl',
    ];
    for (const key of required) {
        if (typeof client?.[key] !== 'function') {
            throw new Error(`Translation provider client missing ${key}`);
        }
    }
    translationProviderClient = client;
    console.log('[TranslationService] Initialized');
}

const initTranslationService = configureTranslationProvider;

function isTranslationProviderConfigured() {
    return Boolean(translationProviderClient);
}

/**
 * 在纯后台 worker 进程（未加载 server/app.js 及 Express 路由）启动时，
 * 显式注册默认翻译客户端，避免后台 TranslationJobs 因未初始化而全部失败。
 */
function ensureTranslationProviderConfigured() {
    if (translationProviderClient) return true;
    const { getAiConfig } = require('./aiConfigStore');
    const {
        translateWithOpenAICompatible,
        resolveBaseUrl,
    } = require('./smartPolishService');
    configureTranslationProvider({
        getAiConfig,
        translateWithOpenAICompatible,
        translateStructureWithOpenAICompatible,
        translateByParagraphsWithOpenAICompatible,
        resolveBaseUrl,
    });
    return true;
}

/**
 * 获取 AI 配置
 */
function getAiConfig() {
    if (!translationProviderClient) {
        throw new Error('Translation service not initialized. Configure translation provider first.');
    }
    return translationProviderClient.getAiConfig();
}

async function loadOperationalEmailForTranslation(emailId, options = {}) {
    const id = Number.parseInt(String(emailId || ''), 10);
    if (!Number.isFinite(id) || id <= 0) {
        throw new Error('邮件不存在');
    }

    const email = await Email.findByPk(id, {
        ...(options.transaction ? { transaction: options.transaction, lock: options.transaction.LOCK.SHARE } : {}),
        ...(options.attributes ? { attributes: options.attributes } : {}),
        include: [{
            model: MailAccount,
            attributes: ['id', 'removedAt'],
            required: Boolean(options.transaction),
        }],
    });
    if (!email) {
        throw new Error('邮件不存在');
    }
    assertMailAccountOperational(email.MailAccount);
    return email;
}

/**
 * 获取当前配置的目标翻译语言
 */
function getTargetLanguage() {
    try {
        return String(getProviderConfig()?.targetLanguage || 'zh-CN');
    } catch {
        return 'zh-CN';
    }
}

/**
 * 保存翻译到缓存
 */
async function saveTranslationCache({ cacheKey, emailId, providerId, model, targetLanguage, sourceHash, isStructured, translation, transaction }) {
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
    }, { transaction });
}

/**
 * 翻译邮件正文（核心服务函数）
 * 
 * @param {Object} options
 * @param {number} options.emailId - 邮件 ID
 * @param {string} [options.text] - 直接传入的文本（优先于 emailId）
 * @param {boolean} [options.force=false] - 是否强制重新翻译
 * @param {boolean} [options.simple=false] - 是否使用简单模式（用于短文本如主题）
 * @returns {Promise<{translation: any, isStructured: boolean, cached: boolean}>}
 */
/**
 * 内部帮助函数：尝试使用指定服务商翻译
 */
async function tryTranslateWithProvider(options) {
    const {
        text,
        provider,
        model,
        simple,
        targetLanguage,
        emailId,
        sourceHash,
        cacheKey,
        sourceText,
        type,
    } = options;

    // 根据翻译类型区分 Token 统计的 feature 名称
    const featureName = type === 'subject' ? 'translation_subject' : 'translation_body';

    const execution = { ...options.execution, startUsage: stage => startUsage({ feature: featureName,
        stage, providerId: provider.id || provider.name, model, emailId, usedFallback: options.execution?.usedFallback,
        queueWaitMs: options.execution?.queueWaitMs }) };
    // 调用 AI 模块的翻译函数
    const {
        translateWithOpenAICompatible,
        translateStructureWithOpenAICompatible,
        translateByParagraphsWithOpenAICompatible,
        resolveBaseUrl
    } = translationProviderClient;

    const maxTokens = provider.maxTokens || 8192;
    const timeoutMs = Number.isFinite(provider.timeoutMs) ? provider.timeoutMs : 90000;

    console.log(`[TranslationService] Translating with ${provider.name}, model: ${model}${simple ? ' (simple mode)' : ''}`);

    // 简单模式
    if (simple) {
        const translatedText = await translateWithOpenAICompatible(
            text,
            resolveBaseUrl(provider.baseUrl),
            provider.apiKey,
            model,
            targetLanguage,
            maxTokens,
            timeoutMs,
            provider.sendMaxTokens !== false, execution
        );

        if (!isValidTranslationPayload(translatedText, { isStructured: false })) {
            throw new Error('上游翻译返回空内容或错误标记，将自动重试');
        }

        // 仅在非强制模式下写入缓存（避免覆盖可能存在的更好版本，虽然理论上 force 才会调这里）
        // 但为了统一，这里总是写入缓存，覆盖旧的
        if (!options.deferCache) saveTranslationCache({
            cacheKey,
            emailId,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
            isStructured: false,
            translation: translatedText,
        }).catch(err => console.warn('[TranslationService] Cache write failed:', err.message));


        return {
            translation: translatedText,
            isStructured: false,
            cached: false,
            sourceText: sourceText || text,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
        };
    }

    // 结构化翻译
    try {
        const translationSegments = await translateStructureWithOpenAICompatible(
            text,
            resolveBaseUrl(provider.baseUrl),
            provider.apiKey,
            model,
            targetLanguage,
            maxTokens,
            timeoutMs,
            provider.sendMaxTokens !== false, execution
        );

        if (!isValidTranslationPayload(translationSegments, { isStructured: true })) {
            throw new Error('上游翻译返回无效或中断（terminated），将自动重试/回退');
        }

        if (!options.deferCache) saveTranslationCache({
            cacheKey,
            emailId,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
            isStructured: true,
            translation: translationSegments,
        }).catch(err => console.warn('[TranslationService] Cache write failed:', err.message));


        return {
            translation: translationSegments,
            isStructured: true,
            cached: false,
            sourceText: sourceText || text,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
        };
    } catch (structureError) {
        // Only content parsing permits another format; provider errors keep their cause.
        if (structureError.code !== 'AI_TRANSLATION_FORMAT') {
            throw structureError;
        }

        console.warn('[TranslationService] Structured translation failed. Retrying by paragraph.');

        const translationSegments = await translateByParagraphsWithOpenAICompatible(
            text,
            resolveBaseUrl(provider.baseUrl),
            provider.apiKey,
            model,
            targetLanguage,
            maxTokens,
            timeoutMs,
            provider.sendMaxTokens !== false, execution
        );

        if (!isValidTranslationPayload(translationSegments, { isStructured: true })) {
            throw new Error('上游翻译返回无效或中断（terminated），将自动重试');
        }

        if (!options.deferCache) saveTranslationCache({
            cacheKey,
            emailId,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
            isStructured: true,
            translation: translationSegments,
        }).catch(err => console.warn('[TranslationService] Cache write failed:', err.message));

        return {
            translation: translationSegments,
            isStructured: true,
            cached: false,
            fallback: 'paragraphs',
            sourceText: sourceText || text,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
        };
    }
}

/**
 * 翻译邮件正文（核心服务函数）
 * 
 * @param {Object} options
 * @param {number} options.emailId - 邮件 ID
 * @param {string} [options.text] - 直接传入的文本（优先于 emailId）
 * @param {boolean} [options.force=false] - 是否强制重新翻译
 * @param {boolean} [options.simple=false] - 是否使用简单模式（用于短文本如主题）
 * @returns {Promise<{translation: any, isStructured: boolean, cached: boolean}>}
 */
async function translateEmail({ emailId, text, force = false, simple = false, type = 'body', workloadFeature, signal, deadline, deferCache = false } = {}) {
    let sourceText = null;

    let email = null;
    if (emailId) {
        email = await loadOperationalEmailForTranslation(emailId);
    }

    // 如果没有提供 text 但提供了 emailId，从数据库获取邮件内容
    if (!text && email) {
        text = getTranslationInput(email);
        sourceText = text;
        if (!text) {
            throw new Error('邮件没有可翻译的内容');
        }
    }

    if (!text) {
        throw new Error('请提供翻译内容或邮件ID');
    }

    if (!translationProviderClient) {
        throw new Error('Translation service not initialized');
    }

    // 获取配置（主 + 备用）
    const { targetLanguage } = getProviderConfig();
    const aiConfig = getAiConfig();
    const candidates = workloadScheduler.resolveConfiguredFeatureCandidates(aiConfig, 'translation');

    if (!candidates.length) {
        throw new Error('未配置翻译服务商');
    }

    const normalizedType = type === 'subject' || simple ? 'subject' : 'body';
    const isSimple = normalizedType === 'subject';
    const expectedStructured = !isSimple;
    const sourceHash = hashTranslationText(text);
    const cacheKey = buildTranslationCacheKey({
        targetLanguage,
        sourceHash,
        type: normalizedType,
    });

    // 1. 检查缓存
    if (!force) {
        try {
            const candidateKeys = [cacheKey];
            if (isSimple) {
                const legacySubjectKey = buildTranslationCacheKey({
                    targetLanguage,
                    sourceHash,
                    type: 'body',
                });
                if (legacySubjectKey !== cacheKey) candidateKeys.push(legacySubjectKey);
            }

            for (const key of candidateKeys) {
                const cached = await TranslationCache.findOne({ where: { cacheKey: key } });
                if (!cached) continue;
                const expired = cached.expiresAt && new Date(cached.expiresAt).getTime() <= Date.now();
                if (expired) continue;
                if (cached.targetLanguage && cached.targetLanguage !== targetLanguage) continue;
                if (Boolean(cached.isStructured) !== expectedStructured) continue;

                const payload = parseCachedTranslation(cached.translation);
                if (!isValidTranslationPayload(payload, { isStructured: expectedStructured })) {
                    console.warn(`[TranslationService] Cache contains invalid/error payload, skipping cache: ${key.substring(0, 50)}...`);
                    continue;
                }

                console.log(`[TranslationService] Cache hit: ${key.substring(0, 50)}...`);
                return {
                    translation: payload,
                    isStructured: Boolean(cached.isStructured),
                    cached: true,
                    sourceText: sourceText || text,
                    providerId: cached.providerId,
                    model: cached.model,
                    targetLanguage,
                    sourceHash,
                };
            }
        } catch (cacheErr) {
            console.warn('[TranslationService] Cache read failed:', cacheErr.message);
        }
    }

    const selectedFeature = workloadFeature || (force
        ? 'translation_retranslation'
        : 'translation_manual');

    return workloadScheduler.runFeature(selectedFeature, {
        candidates, signal, deadline,
        run: async ({ provider, model, signal: workerSignal = signal, deadline: end = deadline, usedFallback, queueWaitMs }) => tryTranslateWithProvider({
            deferCache, execution: { signal: workerSignal, deadline: end, usedFallback, queueWaitMs },
            text,
            provider,
            model,
            simple: isSimple,
            targetLanguage,
            emailId,
            sourceHash,
            cacheKey,
            sourceText,
            force,
            type: normalizedType,
        }),
    });
}

module.exports = {
    translationFormatError,
    configureTranslationProvider,
    initTranslationService,
    isTranslationProviderConfigured,
    ensureTranslationProviderConfigured,
    translateEmail,
    getEmailTextForTranslation,
    stripHtml,
    isMainlyChinese,
    buildTranslationCacheKey,
    getTargetLanguage,
    parseCachedTranslation,
    saveTranslationCache,
    getTranslationInput,
    hasTranslationErrorSegments,
    _internal: {
        DEFAULT_TRANSLATION_CACHE_TTL_DAYS,
        DEFAULT_TRANSLATION_CACHE_TTL_MS,
        loadOperationalEmailForTranslation,
    },
};
