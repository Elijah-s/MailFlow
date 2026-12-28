const express = require('express');
const router = express.Router();
const {
    Op,
} = require('sequelize');
const {
    authMiddleware,
} = require('../../middleware/auth');
const {
    requirePermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
const {
    aiLimiter,
} = require('../../middleware/rateLimit');
const {
    TranslationCache,
} = require('../../models');
const {
    getEmailTextForTranslation,
    getLegacyEmailTextForTranslation,
    hasTranslationErrorSegments,
    parseCachedTranslation,
} = require('../../utils/translationText');
const {
    buildTranslationCacheKey,
    hashTranslationText,
    getLegacyPreEntityFixHashes,
    resolveUsableTranslation,
} = require('../../utils/translationReuse');
const translationJobs = require('../../services/translationJobs');
const translationService = require('../../services/translationService');
const workloadScheduler = require('../../services/workloadScheduler');
const {
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    loadOperationalEmailForAiRoute,
    sendBusyJson,
} = require('./shared');
const aiConfig = require('./config');
const { translateWithOpenAICompatible } = require('../../services/smartPolishService');
const {
    tryRepairTranslationJson,
    translateStructureWithOpenAICompatible,
    translateByParagraphsWithOpenAICompatible,
} = require('../../services/aiTranslationClient');

function getTranslationInput(email) {
    return getEmailTextForTranslation(email, {
        maxChars: process.env.TRANSLATION_MAX_CHARS,
        maxLineLength: process.env.TRANSLATION_MAX_LINE_LENGTH,
    });
}

function getLegacyTranslationInput(email) {
    return getLegacyEmailTextForTranslation(email);
}

router.post('/translate', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), aiLimiter, async (req, res) => {
    try {
        const { text, emailId, force, simple } = req.body || {};
        const result = await translationService.translateEmail({
            emailId,
            text,
            force: force === true,
            simple: simple === true,
            type: simple ? 'subject' : 'body',
            workloadFeature: force === true ? 'translation_retranslation' : 'translation_manual',
        });

        return res.json({
            translation: result.translation,
            isStructured: Boolean(result.isStructured),
            cached: Boolean(result.cached),
            targetLanguage: result.targetLanguage || aiConfig.getAiConfig().targetLanguage || 'zh-CN',
            sourceHash: result.sourceHash || null,
            ...(result.fallback ? { fallback: result.fallback } : {}),
            ...(emailId ? { sourceText: result.sourceText } : {}),
            ...(result.usedFallback ? { usedFallback: true } : {}),
        });
    } catch (error) {
        if (workloadScheduler.isBusyError(error)) {
            return sendBusyJson(res, error);
        }
        if (sendLifecycleError(res, error)) return;
        if (error?.message === '邮件不存在') {
            return res.status(404).json({ error: error.message });
        }
        if (
            error?.message === '邮件没有可翻译的内容' ||
            error?.message === '请提供翻译内容或邮件ID' ||
            error?.message === '未配置翻译服务商' ||
            error?.message === 'API Key 未配置'
        ) {
            return res.status(400).json({ error: error.message });
        }
        console.error('[Translation] Error:', error);
        res.status(500).json({ error: error.message || 'Translation failed' });
    }
});

// ==========================================
// Async Translation Jobs (Root-cause fix for Nginx 120s timeout)
// ==========================================
router.post('/translate/jobs', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), aiLimiter, async (req, res) => {
    try {
        const { emailId, force = false, type = 'body' } = req.body || {};
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) {
            return res.status(400).json({ error: '无效的邮件ID' });
        }

        const normalizedType = type === 'subject' ? 'subject' : 'body';
        // Enforce strict type/mode symmetry: body is always structured, subject is always simple.
        const normalizedSimple = normalizedType === 'subject';

        const job = await translationJobs.enqueueEmailTranslation(id, { force, simple: normalizedSimple, type: normalizedType });
        res.json({ jobId: job.id, status: job.status });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[TranslationJob] Create error:', error);
        res.status(500).json({ error: error.message || 'Failed to create translation job' });
    }
});

router.get('/translate/jobs/:jobId', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), async (req, res) => {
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
        const attributes = ['id', 'accountId'];
        if (job.status === 'succeeded') attributes.push(...(job.type === 'subject' ? ['subject'] : ['body', 'htmlBody']));
        const email = await loadOperationalEmailForAiRoute(job.emailId, { attributes });

        const translation = job.translation ? parseCachedTranslation(job.translation) : null;

        // Historical bug: jobs may be marked succeeded but contain placeholder error segments.
        // If detected, requeue the job so clients won't display "[Translation Error: ...]".
        if (job.status === 'succeeded' && translation && hasTranslationErrorSegments(translation)) {
            await translationJobs.requeueJob(job.id, '检测到翻译结果包含错误段落（terminated），已自动重试', job.executionGeneration);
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
                sourceText: fresh.sourceText ?? null,
            });
        }

        const targetLanguage = aiConfig.getAiConfig().targetLanguage || 'zh-CN';
        const jobType = job.type === 'subject' ? 'subject' : 'body';

        if (job.status === 'succeeded') {
            const currentText = jobType === 'subject'
                ? String(email?.subject || '').trim()
                : getTranslationInput(email);
            const currentSourceHash = currentText ? hashTranslationText(currentText) : null;
            const resolved = currentSourceHash
                ? resolveUsableTranslation({
                    email,
                    type: jobType,
                    targetLanguage,
                    candidate: job,
                    currentText,
                    currentSourceHash,
                    options: {
                        maxChars: process.env.TRANSLATION_MAX_CHARS,
                        maxLineLength: process.env.TRANSLATION_MAX_LINE_LENGTH,
                    },
                })
                : { usable: false };

            if (!resolved.usable) {
                return res.json({
                    jobId: job.id,
                    emailId: job.emailId,
                    type: jobType,
                    status: 'stale',
                    attempts: job.attempts,
                    maxAttempts: job.maxAttempts,
                    nextRunAt: null,
                    startedAt: job.startedAt,
                    finishedAt: job.finishedAt,
                    error: null,
                    isStructured: job.isStructured,
                    translation: null,
                    sourceText: null,
                    targetLanguage,
                    sourceHash: currentSourceHash,
                });
            }

            return res.json({
                jobId: job.id,
                emailId: job.emailId,
                type: jobType,
                status: 'succeeded',
                attempts: job.attempts,
                maxAttempts: job.maxAttempts,
                nextRunAt: job.nextRunAt,
                startedAt: job.startedAt,
                finishedAt: job.finishedAt,
                error: job.error,
                isStructured: jobType === 'body',
                translation: resolved.translation,
                sourceText: resolved.sourceText,
                targetLanguage: resolved.targetLanguage,
                sourceHash: resolved.sourceHash,
            });
        }

        res.json({
            jobId: job.id,
            emailId: job.emailId,
            type: jobType,
            status: job.status,
            attempts: job.attempts,
            maxAttempts: job.maxAttempts,
            nextRunAt: job.nextRunAt,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            error: job.error,
            isStructured: job.isStructured,
            translation,
            sourceText: job.sourceText ?? null,
            targetLanguage: job.targetLanguage || targetLanguage,
            sourceHash: job.sourceHash || null,
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[TranslationJob] Get error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : (error.message || 'Failed to fetch translation job') });
    }
});

router.get('/translate/jobs/by-email/:emailId', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), async (req, res) => {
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

        // Only return matching in-flight jobs. Completed jobs should be served via translation cache.
        const email = await loadOperationalEmailForAiRoute(emailId, {
            attributes: ['id', 'subject', 'body', 'htmlBody', 'accountId'],
        });
        const targetLanguage = aiConfig.getAiConfig().targetLanguage || 'zh-CN';
        const currentText = type === 'subject'
            ? String(email?.subject || '').trim()
            : getTranslationInput(email);
        const currentSourceHash = currentText ? hashTranslationText(currentText) : null;
        const job = await translationJobs.getLatestJobForEmail(emailId, type, {
            inFlightOnly: true,
            targetLanguage,
            sourceHash: currentSourceHash,
        });
        if (!job) return res.json({ jobId: null });
        res.json({ jobId: job.id, status: job.status });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[TranslationJob] By-email error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : (error.message || 'Failed to fetch translation job') });
    }
});

// 获取邮件的缓存翻译（用于自动显示预翻译内容）
router.get('/translate/cache/:emailId', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), async (req, res) => {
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
        const email = await loadOperationalEmailForAiRoute(emailId);

        // 获取翻译服务商配置（与 translate 接口保持一致）
        let provider, model;
        const currentAiConfig = aiConfig.getAiConfig();
        const translationAssignment = currentAiConfig.featureAssignment?.translation;

        if (translationAssignment?.providerId) {
            provider = currentAiConfig.providers.find(p => p.id === translationAssignment.providerId);
            model = translationAssignment.model;
        }

        if (!provider) {
            provider = currentAiConfig.providers.find(p => p.isActive);
            model = provider?.models?.[0];
        }

        if (!provider || !model) {
            return res.json({ cached: false });
        }

        const targetLanguage = currentAiConfig.targetLanguage || 'zh-CN';
        const translationOptions = {
            maxChars: process.env.TRANSLATION_MAX_CHARS,
            maxLineLength: process.env.TRANSLATION_MAX_LINE_LENGTH,
        };

        const text = getTranslationInput(email);
        const legacyText = !text ? '' : getLegacyTranslationInput(email);
        const noErrorTranslation = { [Op.notILike]: '%[Translation Error:%' };
        const now = new Date();

        async function findSubjectCache() {
            const subjectText = (email.subject || '').trim();
            if (!subjectText) return null;
            const subjectHash = hashTranslationText(subjectText);
            const subjectCacheKey = buildTranslationCacheKey({
                targetLanguage,
                sourceHash: subjectHash,
                type: 'subject',
            });
            const legacySubjectCacheKey = buildTranslationCacheKey({
                targetLanguage,
                sourceHash: subjectHash,
                type: 'body',
            });

            const subjectCandidates = [];
            const seenIds = new Set();
            const pushCandidate = (row) => {
                if (!row) return;
                const key = row.id ?? row.cacheKey;
                if (key != null && seenIds.has(key)) return;
                if (key != null) seenIds.add(key);
                subjectCandidates.push(row);
            };

            const byNewKey = await TranslationCache.findOne({
                where: { cacheKey: subjectCacheKey, translation: noErrorTranslation },
            });
            pushCandidate(byNewKey);

            if (legacySubjectCacheKey !== subjectCacheKey) {
                const byLegacyKey = await TranslationCache.findOne({
                    where: { cacheKey: legacySubjectCacheKey, isStructured: false, translation: noErrorTranslation },
                });
                pushCandidate(byLegacyKey);
            }

            const byEmailRows = typeof TranslationCache.findAll === 'function'
                ? await TranslationCache.findAll({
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
                    limit: 5,
                })
                : [];
            byEmailRows.forEach(pushCandidate);

            for (const candidate of subjectCandidates) {
                const resolved = resolveUsableTranslation({
                    email,
                    type: 'subject',
                    targetLanguage,
                    candidate,
                    currentText: subjectText,
                    currentSourceHash: subjectHash,
                });
                if (resolved.usable) {
                    return resolved.translation;
                }
            }
            return null;
        }

        // 正文为空时：仅尝试返回已缓存的标题翻译
        if (!text) {
            const subjectOnly = await findSubjectCache();
            if (subjectOnly) {
                console.log(`[Translation] Subject-only cache hit for email #${emailId}`);
                return res.json({
                    cached: true,
                    translation: null,
                    subjectTranslation: subjectOnly,
                    isStructured: false,
                    sourceText: '',
                    targetLanguage,
                    sourceHash: null,
                });
            }
            return res.json({ cached: false, targetLanguage, sourceHash: null });
        }

        const sourceHash = hashTranslationText(text);
        const cacheKey = buildTranslationCacheKey({
            targetLanguage,
            sourceHash,
            type: 'body',
        });

        const legacySourceHash = legacyText && legacyText !== text
            ? hashTranslationText(legacyText)
            : null;
        const legacyCacheKey = legacySourceHash
            ? buildTranslationCacheKey({
                targetLanguage,
                sourceHash: legacySourceHash,
                type: 'body',
            })
            : null;

        const preEntityFixInfo = email.htmlBody
            ? getLegacyPreEntityFixHashes(email, translationOptions)
            : null;
        const preEntityFixHashes = [];
        if (preEntityFixInfo) {
            if (preEntityFixInfo.legacyHash && preEntityFixInfo.legacyHash !== sourceHash) {
                preEntityFixHashes.push(preEntityFixInfo.legacyHash);
            }
            if (
                preEntityFixInfo.legacyUncappedHash
                && preEntityFixInfo.legacyUncappedHash !== sourceHash
                && !preEntityFixHashes.includes(preEntityFixInfo.legacyUncappedHash)
            ) {
                preEntityFixHashes.push(preEntityFixInfo.legacyUncappedHash);
            }
        }

        const bodyCandidates = [];
        const seenBodyIds = new Set();
        const pushBodyCandidate = (row) => {
            if (!row) return;
            const key = row.id ?? row.cacheKey;
            if (key != null && seenBodyIds.has(key)) return;
            if (key != null) seenBodyIds.add(key);
            bodyCandidates.push(row);
        };

        // 1) Exact current sourceHash cache key
        pushBodyCandidate(await TranslationCache.findOne({
            where: { cacheKey, isStructured: true, translation: noErrorTranslation },
        }));

        // 2) Exact current sourceHash by emailId (allows model switches & non-expired siblings)
        if (typeof TranslationCache.findAll === 'function') {
            const byEmailExact = await TranslationCache.findAll({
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
                limit: 5,
            });
            byEmailExact.forEach(pushBodyCandidate);
        }

        // 3) Legacy uncapped (same decoded text if uncapped == current)
        if (legacyCacheKey && legacyCacheKey !== cacheKey) {
            pushBodyCandidate(await TranslationCache.findOne({
                where: { cacheKey: legacyCacheKey, isStructured: true, translation: noErrorTranslation },
            }));
        }

        // 4) Strict entity-only pre-fix historical candidates (validated via resolveUsableTranslation)
        for (const oldHash of preEntityFixHashes) {
            const oldKey = buildTranslationCacheKey({
                targetLanguage,
                sourceHash: oldHash,
                type: 'body',
            });
            pushBodyCandidate(await TranslationCache.findOne({
                where: { cacheKey: oldKey, isStructured: true, translation: noErrorTranslation },
            }));
        }
        if (preEntityFixHashes.length > 0 && typeof TranslationCache.findAll === 'function') {
            const byEmailLegacy = await TranslationCache.findAll({
                where: {
                    emailId,
                    targetLanguage,
                    sourceHash: { [Op.in]: preEntityFixHashes },
                    isStructured: true,
                    translation: noErrorTranslation,
                    [Op.or]: [
                        { expiresAt: null },
                        { expiresAt: { [Op.gt]: now } },
                    ],
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                limit: 5,
            });
            byEmailLegacy.forEach(pushBodyCandidate);
        }

        let resolvedBody = null;
        for (const candidate of bodyCandidates) {
            const resolved = resolveUsableTranslation({
                email,
                type: 'body',
                targetLanguage,
                candidate,
                currentText: text,
                currentSourceHash: sourceHash,
                options: translationOptions,
            });
            if (resolved.usable) {
                resolvedBody = resolved;
                break;
            }
        }

        if (!resolvedBody) {
            return res.json({ cached: false, targetLanguage, sourceHash });
        }

        // 同时获取主题翻译（如果有）
        const subjectTranslation = await findSubjectCache();

        console.log(`[Translation] Cache hit (${resolvedBody.mode}) for email #${emailId}`);
        res.json({
            cached: true,
            translation: resolvedBody.translation,
            subjectTranslation,
            isStructured: true,
            sourceText: resolvedBody.sourceText,
            targetLanguage: resolvedBody.targetLanguage,
            sourceHash: resolvedBody.sourceHash,
        });

    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[Translation Cache] Error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : (error.message || 'Failed to get cached translation') });
    }
});

module.exports = router;

module.exports.buildTranslationCacheKey = buildTranslationCacheKey;
module.exports.hasTranslationErrorSegments = hasTranslationErrorSegments;
module.exports.tryRepairTranslationJson = tryRepairTranslationJson;
module.exports.translateWithOpenAICompatible = translateWithOpenAICompatible;
module.exports.translateStructureWithOpenAICompatible = translateStructureWithOpenAICompatible;
module.exports.translateByParagraphsWithOpenAICompatible = translateByParagraphsWithOpenAICompatible;
