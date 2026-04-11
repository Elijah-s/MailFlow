/**
 * Translation Service Module
 * 
 * 提供统一的翻译服务接口，供 HTTP 路由和后台服务（如 TranslationPreloader）使用。
 * 这避免了后台服务需要通过 HTTP 调用受保护的 API 端点。
 */

const crypto = require('crypto');
const { TranslationCache, Email } = require('../models');
const { getEmailTextForTranslation, stripHtml } = require('../utils/translationText');
const { logTokenUsage, estimateTokens } = require('./tokenUsageService');

const DEFAULT_TRANSLATION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// 存储对 ai.js 中函数的引用，在运行时初始化
let aiModule = null;

function hasTranslationErrorSegments(value) {
    if (!Array.isArray(value)) return false;
    return value.some(seg => {
        const translated = String(seg?.translated || '');
        return translated.includes('[Translation Error:');
    });
}

/**
 * 判断是否应该触发故障转移
 * 网络超时、连接错误等可重试错误应该切换到备用服务商
 */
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
 * 初始化翻译服务（必须在服务器启动时调用）
 * @param {Object} module - ai.js 导出的模块
 */
function initTranslationService(module) {
    aiModule = module;
    console.log('[TranslationService] Initialized');
}

/**
 * 获取 AI 配置
 */
function getAiConfig() {
    if (!aiModule) {
        throw new Error('Translation service not initialized. Call initTranslationService first.');
    }
    return aiModule.getAiConfig();
}

function getTranslationInput(email) {
    return getEmailTextForTranslation(email, {
        maxChars: process.env.TRANSLATION_MAX_CHARS,
        maxLineLength: process.env.TRANSLATION_MAX_LINE_LENGTH,
    });
}

/**
 * 构建翻译缓存键
 * 注意：缓存 key 不绑定 providerId/model，确保切换服务商/模型后仍能命中缓存
 */
function buildTranslationCacheKey({ targetLanguage, sourceHash }) {
    const safeLang = String(targetLanguage || 'zh-CN');
    return `tr:${safeLang}:${sourceHash}`;
}

/**
 * 解析缓存的翻译
 */
function parseCachedTranslation(value) {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return '';
    try {
        return JSON.parse(trimmed);
    } catch {
        return trimmed;
    }
}

/**
 * 保存翻译到缓存
 */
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
        force,
        type,
    } = options;

    // 根据翻译类型区分 Token 统计的 feature 名称
    const featureName = type === 'subject' ? 'translation_subject' : 'translation_body';

    // 调用 AI 模块的翻译函数
    const {
        translateWithOpenAICompatible,
        translateStructureWithOpenAICompatible,
        translateByParagraphsWithOpenAICompatible,
        resolveBaseUrl
    } = aiModule;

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
            provider.sendMaxTokens !== false
        );

        // 仅在非强制模式下写入缓存（避免覆盖可能存在的更好版本，虽然理论上 force 才会调这里）
        // 但为了统一，这里总是写入缓存，覆盖旧的
        saveTranslationCache({
            cacheKey,
            emailId,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
            isStructured: false,
            translation: translatedText,
        }).catch(err => console.warn('[TranslationService] Cache write failed:', err.message));

        // 记录 token 消耗
        const promptEst = estimateTokens(text);
        const completionEst = estimateTokens(translatedText);
        logTokenUsage({
            feature: featureName,
            providerId: provider.id || provider.name,
            model,
            promptTokens: promptEst,
            completionTokens: completionEst,
            totalTokens: promptEst + completionEst,
            emailId,
        });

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
            provider.sendMaxTokens !== false
        );

        if (hasTranslationErrorSegments(translationSegments)) {
            throw new Error('上游翻译请求被中断（terminated），将自动重试/回退');
        }

        saveTranslationCache({
            cacheKey,
            emailId,
            providerId: provider.id || provider.name || null,
            model,
            targetLanguage,
            sourceHash,
            isStructured: true,
            translation: translationSegments,
        }).catch(err => console.warn('[TranslationService] Cache write failed:', err.message));

        // 记录 token 消耗
        const translatedContent = Array.isArray(translationSegments) ? translationSegments.map(s => s?.translated || '').join(' ') : String(translationSegments);
        const promptEst = estimateTokens(text);
        const completionEst = estimateTokens(translatedContent);
        logTokenUsage({
            feature: featureName,
            providerId: provider.id || provider.name,
            model,
            promptTokens: promptEst,
            completionTokens: completionEst,
            totalTokens: promptEst + completionEst,
            emailId,
        });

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
        // 如果是 terminated/timeout 等网络错误，直接抛出，由上层决定是否切换服务商
        if (isFailoverError(structureError)) {
            throw structureError;
        }

        console.warn(`[TranslationService] Structured translation failed with ${provider.name}, falling back to paragraphs:`, structureError.message);

        const translationSegments = await translateByParagraphsWithOpenAICompatible(
            text,
            resolveBaseUrl(provider.baseUrl),
            provider.apiKey,
            model,
            targetLanguage,
            maxTokens,
            timeoutMs,
            provider.sendMaxTokens !== false
        );

        if (hasTranslationErrorSegments(translationSegments)) {
            throw new Error('上游翻译请求被中断（terminated），将自动重试');
        }

        saveTranslationCache({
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
async function translateEmail({ emailId, text, force = false, simple = false, type = 'body' }) {
    if (!aiModule) {
        throw new Error('Translation service not initialized');
    }

    let sourceText = null;

    // 如果没有提供 text 但提供了 emailId，从数据库获取邮件内容
    if (!text && emailId) {
        const email = await Email.findByPk(emailId);
        if (!email) {
            throw new Error('邮件不存在');
        }
        text = getTranslationInput(email);
        sourceText = text;
        if (!text) {
            throw new Error('邮件没有可翻译的内容');
        }
    }

    if (!text) {
        throw new Error('请提供翻译内容或邮件ID');
    }

    // 获取配置（主 + 备用）
    const { primary, fallback, targetLanguage } = getProviderConfig();

    if (!primary.provider) {
        throw new Error('未配置翻译服务商');
    }
    if (!primary.provider.apiKey) {
        throw new Error('API Key 未配置');
    }

    const sourceHash = crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
    const cacheKey = buildTranslationCacheKey({
        targetLanguage,
        sourceHash,
    });

    // 1. 检查缓存
    if (!force) {
        try {
            const cached = await TranslationCache.findOne({ where: { cacheKey } });
            if (cached) {
                const expired = cached.expiresAt && new Date(cached.expiresAt).getTime() <= Date.now();
                if (!expired) {
                    const payload = parseCachedTranslation(cached.translation);
                    console.log(`[TranslationService] Cache hit: ${cacheKey.substring(0, 50)}...`);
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
            }
        } catch (cacheErr) {
            console.warn('[TranslationService] Cache read failed:', cacheErr.message);
        }
    }

    // 2. 尝试主服务商
    try {
        const result = await tryTranslateWithProvider({
            text,
            provider: primary.provider,
            model: primary.model || primary.provider.models?.[0],
            simple,
            targetLanguage,
            emailId,
            sourceHash,
            cacheKey,
            sourceText,
            force,
            type,
        });
        return result;
    } catch (primaryErr) {
        // 3. 判断是否需要故障转移
        const canFailover = fallback && fallback.provider && isFailoverError(primaryErr);

        if (!canFailover) {
            console.error(`[TranslationService] Primary provider failed: ${primaryErr.message}`);
            throw primaryErr;
        }

        console.warn(`[TranslationService] Primary provider failed (${primaryErr.message}), switching to fallback: ${fallback.provider.name}`);

        // 4. 尝试备用服务商
        try {
            const result = await tryTranslateWithProvider({
                text,
                provider: fallback.provider,
                model: fallback.model || fallback.provider.models?.[0],
                simple,
                targetLanguage,
                emailId,
                sourceHash,
                // 缓存 key 不再绑定 provider+model，主/备服务商共享同一缓存
                cacheKey,
                sourceText,
                force,
                type,
            });

            // 标记使用了 fallback
            result.usedFallback = true;
            return result;
        } catch (fallbackErr) {
            console.error(`[TranslationService] Fallback provider also failed: ${fallbackErr.message}`);
            // 抛出备用服务商的错误，或者原始错误？抛出备用错误更直观（最后一次尝试的错误）
            throw fallbackErr;
        }
    }
}

/**
 * 检测文本是否主要是中文
 */
function isMainlyChinese(text) {
    if (!text || typeof text !== 'string') return false;
    const chineseRegex = /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/g;
    const chineseMatches = text.match(chineseRegex) || [];
    const allCharsRegex = /\S/g;
    const allMatches = text.match(allCharsRegex) || [];
    if (allMatches.length === 0) return false;
    const chineseRatio = chineseMatches.length / allMatches.length;
    return chineseRatio > 0.5;
}

module.exports = {
    initTranslationService,
    translateEmail,
    getEmailTextForTranslation,
    stripHtml,
    isMainlyChinese,
    buildTranslationCacheKey,
    parseCachedTranslation,
    saveTranslationCache,
};
