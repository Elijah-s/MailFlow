/**
 * Translation Preloader Service
 * 
 * 自动预翻译新邮件，提升用户体验。
 * 触发时机：每次 IMAP 同步完成后自动执行。
 * 
 * 规则：
 * - 处理来信与已发往来邮件，覆盖客服打开线程前的常见历史记录
 * - 跳过纯中文邮件
 * - 每封邮件间隔 1 秒避免 API 限流
 * - 直接调用翻译服务模块，避免 HTTP 调用和认证问题
 */

const { Email, MailAccount, TranslationCache, TranslationJob } = require('../models');
const { Op } = require('sequelize');
const translationService = require('./translationService');
const translationJobs = require('./translationJobs');
const {
    hashTranslationText,
    isMatchingActiveJob,
    getLegacyPreEntityFixHashes,
    resolveUsableTranslation,
} = require('../utils/translationReuse');

// 每次处理的最大邮件数（0 表示不限制）
const MAX_EMAILS_PER_RUN = Number.isFinite(Number(process.env.TRANSLATION_PRELOADER_MAX_EMAILS_PER_RUN))
    ? Math.max(0, Number(process.env.TRANSLATION_PRELOADER_MAX_EMAILS_PER_RUN))
    : 50;

// 每封邮件处理间隔（毫秒）
const DELAY_BETWEEN_EMAILS_MS = Number.isFinite(Number(process.env.TRANSLATION_PRELOADER_DELAY_MS))
    ? Math.max(0, Number(process.env.TRANSLATION_PRELOADER_DELAY_MS))
    : 1000;

// 预翻译回填窗口（天）：用于覆盖“已存在但尚未预翻译”的邮件
function resolvePreloaderLookbackDays(env = process.env) {
    const raw = env?.TRANSLATION_PRELOADER_LOOKBACK_DAYS;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return 30;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : 30;
}

const LOOKBACK_DAYS = resolvePreloaderLookbackDays();

/**
 * 去除 HTML 标签，获取纯文本（使用服务模块的函数）
 */
const stripHtml = translationService.stripHtml;

/**
 * 检测文本是否主要是中文（使用服务模块的函数）
 */
const isMainlyChinese = translationService.isMainlyChinese;

const PRELOAD_FOLDER_KEYWORDS = [
    'inbox',
    '收件箱',
    'sent',
    '已发送',
    '已发',
    '发件箱',
];

function isTranslationPreloadDirection(direction) {
    return direction === 'incoming' || direction === 'outgoing';
}

function isTranslationPreloadFolder(folder) {
    const normalized = String(folder || '').toLowerCase();
    return PRELOAD_FOLDER_KEYWORDS.some(keyword => normalized.includes(keyword));
}

async function enqueueEmailBodyTranslation(emailId) {
    try {
        const job = await translationJobs.enqueueEmailTranslation(emailId, { type: 'body', force: false, simple: false });
        return { success: true, jobId: job.id, status: job.status };
    } catch (error) {
        console.error('[TranslationPreloader] Enqueue body translation failed:', error.message);
        return { success: false, error: error.message };
    }
}

async function enqueueEmailSubjectTranslation(emailId) {
    try {
        const job = await translationJobs.enqueueEmailTranslation(emailId, { type: 'subject', force: false, simple: true });
        return { success: true, jobId: job.id, status: job.status };
    } catch (error) {
        console.error('[TranslationPreloader] Enqueue subject translation failed:', error.message);
        return { success: false, error: error.message };
    }
}

/**
 * 获取需要预翻译的邮件
 * 支持“回填”：翻译最近一段时间内的未翻译邮件（cron 每 30 分钟执行一次）
 */
const verified = new Map();
const cursors = new Map();
let accountOffset = 0;
const {estimateTokens} = require('./tokenUsageService');
function scanBudget() {
    return { remaining: Number(process.env.TRANSLATION_PRELOAD_INPUT_BUDGET) || 100000,
        candidates: Number(process.env.TRANSLATION_PRELOAD_CANDIDATES) || 3000 };
}
async function getEmailsToTranslate(accountId, budget = scanBudget()) {
    const lookbackCutoff = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
    const now = new Date();
    const candidateLimit = Math.min((MAX_EMAILS_PER_RUN || 100) * 6, 500, budget.candidates);
    if (candidateLimit <= 0) return [];
    const targetLanguage = translationService.getTargetLanguage();
    const position = cursors.get(accountId);
    const cursor = position?.deep ? position.cursor : null;

    // 查询新同步的、在目标文件夹中的往来邮件。outgoing 也预翻译，避免客服展开已发记录时才等待模型。
    const headers = await Email.findAll({
        where: {
            accountId,
            ...(cursor ? { [Op.or]: [ {receivedAt:{[Op.lt]:cursor.receivedAt}},
                {receivedAt:cursor.receivedAt,id:{[Op.lt]:cursor.id}} ] } : {}),
            direction: { [Op.in]: ['incoming', 'outgoing'] },
            receivedAt: { [Op.gte]: lookbackCutoff },
            folder: {
                [Op.or]: [
                    // 收件箱
                    { [Op.iLike]: '%inbox%' },
                    { [Op.iLike]: '%收件箱%' },
                    // 已发/发件箱（保留，便于其他客服接手时直接查看历史回复）
                    { [Op.iLike]: '%sent%' },
                    { [Op.iLike]: '%已发送%' },
                    { [Op.iLike]: '%已发%' },
                    { [Op.iLike]: '%发件箱%' },
                ]
            }
        },
        attributes: ['id','receivedAt','updatedAt','folder','direction'],
        order: [['receivedAt','DESC'],['id','DESC']], limit:candidateLimit,
    });
    budget.candidates -= headers.length;
    if (headers.length === candidateLimit) {
        const {id, receivedAt} = headers.at(-1);
        cursors.set(accountId,{deep:!cursor,cursor:cursor ? {id,receivedAt} : position?.cursor || {id,receivedAt}});
    }
    else cursors.delete(accountId);
    // Alternate fresh sweeps and progressively deeper pages without storing any message body.
    const keyOf = row => [accountId,row.id,targetLanguage,process.env.TRANSLATION_MAX_CHARS,process.env.TRANSLATION_MAX_LINE_LENGTH].join(':');
    const ids = headers.filter(row => {
        const match = verified.get(keyOf(row));
        return !row.updatedAt || !match || match.version !== +new Date(row.updatedAt) || match.until <= +now;
    }).map(row=>row.id);
    const emails = [];
    for (let index=0; index<ids.length; index+=50) {
        const chunk = await Email.findAll({ where:{accountId,id:{[Op.in]:ids.slice(index,index+50)}},
            attributes:['id','subject','body','htmlBody','folder','direction','receivedAt','updatedAt'],
            order:[['receivedAt','DESC'],['id','DESC']] });
        emails.push(...chunk);
    }
    if (!emails.length) return [];
    const emailIds = emails.map(e => e.id);
    const translationOptions = {
        maxChars: process.env.TRANSLATION_MAX_CHARS,
        maxLineLength: process.env.TRANSLATION_MAX_LINE_LENGTH,
    };

    // 预计算每封邮件的当前权威正文、标题及其哈希（显式区分 HTML 与纯文本）
    const emailMetaById = new Map();
    for (const email of emails) {
        const bodyText = translationService.getTranslationInput(email);
        const bodyHash = bodyText ? hashTranslationText(bodyText) : null;
        const subjectText = String(email.subject || '').trim();
        const subjectHash = subjectText ? hashTranslationText(subjectText) : null;
        const legacyInfo = email.htmlBody ? getLegacyPreEntityFixHashes(email, translationOptions) : null;
        const legacyBodyHashes = new Set();
        if (legacyInfo?.legacyHash && legacyInfo.legacyHash !== bodyHash) {
            legacyBodyHashes.add(legacyInfo.legacyHash);
        }
        if (legacyInfo?.legacyUncappedHash && legacyInfo.legacyUncappedHash !== bodyHash) {
            legacyBodyHashes.add(legacyInfo.legacyUncappedHash);
        }
        emailMetaById.set(email.id, {
            email,
            bodyText,
            bodyHash,
            subjectText,
            subjectHash,
            legacyBodyHashes,
        });
    }

    // 第 1 步：只读取缓存与任务的轻量元数据，不一次性全量加载所有历史译文
    const [cacheMetaRows, jobMetaRows] = await Promise.all([
        TranslationCache.findAll({
            where: {
                emailId: { [Op.in]: emailIds },
                [Op.or]: [
                    { expiresAt: null },
                    { expiresAt: { [Op.gt]: now } },
                ],
                translation: { [Op.notILike]: '%[Translation Error:%' },
            },
            attributes: ['id', 'emailId', 'isStructured', 'targetLanguage', 'sourceHash', 'expiresAt'],
        }),
        typeof TranslationJob?.findAll === 'function'
            ? TranslationJob.findAll({
                where: {
                    emailId: { [Op.in]: emailIds },
                    type: { [Op.in]: ['body', 'subject'] },
                    [Op.or]: [
                        { status: { [Op.in]: ['queued', 'running', 'retrying'] } },
                        {
                            status: 'succeeded',
                            translation: {
                                [Op.ne]: null,
                                [Op.notILike]: '%[Translation Error:%',
                            },
                        },
                    ],
                },
                attributes: ['id', 'emailId', 'type', 'status', 'simple', 'isStructured', 'targetLanguage', 'sourceHash'],
            })
            : Promise.resolve([]),
    ]);

    const activeIds = new Set(jobMetaRows.filter(job=>job.status!=='succeeded').map(job=>job.emailId));
    const expiry = new Map();
    for (const cache of cacheMetaRows) if (cache.expiresAt) {
        expiry.set(cache.emailId, Math.min(expiry.get(cache.emailId) ?? Infinity, +new Date(cache.expiresAt)));
    }
    const bodyReadyEmailIds = new Set();
    const subjectReadyEmailIds = new Set();

    // 进行中任务统一通过 isMatchingActiveJob 校验（含 simple/isStructured 与目标语言）
    for (const job of jobMetaRows) {
        const meta = emailMetaById.get(job.emailId);
        if (!meta) continue;
        if (job.type === 'subject') {
            if (meta.subjectHash && isMatchingActiveJob(job, {
                type: 'subject',
                targetLanguage,
                sourceHash: meta.subjectHash,
            })) {
                subjectReadyEmailIds.add(job.emailId);
            }
        } else if (meta.bodyHash && isMatchingActiveJob(job, {
            type: 'body',
            targetLanguage,
            sourceHash: meta.bodyHash,
        })) {
            bodyReadyEmailIds.add(job.emailId);
        }
    }

    // 筛选需要校验实际译文内容的候选行（包括精确命中和可修复旧哈希，防止无效/空译文被永久跳过）
    const candidateCacheMeta = [];
    for (const cache of cacheMetaRows) {
        const meta = emailMetaById.get(cache.emailId);
        if (!meta) continue;
        if (cache.targetLanguage !== targetLanguage) continue;
        if (cache.isStructured) {
            if (bodyReadyEmailIds.has(cache.emailId) || !meta.bodyHash) continue;
            if (cache.sourceHash === meta.bodyHash || meta.legacyBodyHashes.has(cache.sourceHash)) {
                candidateCacheMeta.push(cache);
            }
        } else {
            if (subjectReadyEmailIds.has(cache.emailId) || !meta.subjectHash) continue;
            if (cache.sourceHash === meta.subjectHash) {
                candidateCacheMeta.push(cache);
            }
        }
    }

    const candidateJobMeta = [];
    for (const job of jobMetaRows) {
        if (job.status !== 'succeeded') continue;
        const meta = emailMetaById.get(job.emailId);
        if (!meta) continue;
        if (job.targetLanguage !== targetLanguage) continue;
        const isSubject = job.type === 'subject';
        if (Boolean(job.isStructured) !== !isSubject) continue;
        if (isSubject) {
            if (subjectReadyEmailIds.has(job.emailId) || !meta.subjectHash) continue;
            if (job.sourceHash === meta.subjectHash || job.sourceHash == null) {
                candidateJobMeta.push(job);
            }
        } else {
            if (bodyReadyEmailIds.has(job.emailId) || !meta.bodyHash) continue;
            if (
                job.sourceHash === meta.bodyHash
                || meta.legacyBodyHashes.has(job.sourceHash)
                || job.sourceHash == null
            ) {
                candidateJobMeta.push(job);
            }
        }
    }

    // 第 2 步：分批按 ID 加载候选记录的译文内容并逐项校验
    const HYDRATE_CHUNK_SIZE = 50;
    const hydrateByIds = async (Model, rows, attributes) => {
        const inlineRows = [];
        const idsToFetch = [];
        for (const row of rows) {
            if (row.translation !== undefined) {
                inlineRows.push(row);
            } else if (row.id != null) {
                idsToFetch.push(row.id);
            }
        }
        if (idsToFetch.length === 0) return inlineRows;
        const fetched = [];
        for (let i = 0; i < idsToFetch.length; i += HYDRATE_CHUNK_SIZE) {
            const chunk = idsToFetch.slice(i, i + HYDRATE_CHUNK_SIZE);
            const loaded = await Model.findAll({
                where: { id: { [Op.in]: chunk } },
                attributes,
            });
            fetched.push(...loaded);
        }
        return [...inlineRows, ...fetched];
    };

    const hydratedCaches = await hydrateByIds(
        TranslationCache,
        candidateCacheMeta,
        ['id', 'emailId', 'isStructured', 'targetLanguage', 'sourceHash', 'expiresAt', 'translation'],
    );
    for (const cache of hydratedCaches) {
        const meta = emailMetaById.get(cache.emailId);
        if (!meta) continue;
        const type = cache.isStructured ? 'body' : 'subject';
        const readySet = type === 'body' ? bodyReadyEmailIds : subjectReadyEmailIds;
        if (readySet.has(cache.emailId)) continue;
        const currentText = type === 'body' ? meta.bodyText : meta.subjectText;
        const currentSourceHash = type === 'body' ? meta.bodyHash : meta.subjectHash;
        if (!currentSourceHash) continue;

        const resolved = resolveUsableTranslation({
            email: meta.email,
            type,
            targetLanguage,
            candidate: cache,
            currentText,
            currentSourceHash,
            options: translationOptions,
        });
        if (resolved.usable) {
            readySet.add(cache.emailId);
        }
    }

    const remainingJobMeta = candidateJobMeta.filter(job => (
        job.type === 'subject'
            ? !subjectReadyEmailIds.has(job.emailId)
            : !bodyReadyEmailIds.has(job.emailId)
    ));
    const hydratedJobs = await hydrateByIds(
        TranslationJob,
        remainingJobMeta,
        ['id', 'emailId', 'type', 'status', 'isStructured', 'targetLanguage', 'sourceHash', 'sourceText', 'translation'],
    );
    for (const job of hydratedJobs) {
        const meta = emailMetaById.get(job.emailId);
        if (!meta) continue;
        const type = job.type === 'subject' ? 'subject' : 'body';
        const readySet = type === 'body' ? bodyReadyEmailIds : subjectReadyEmailIds;
        if (readySet.has(job.emailId)) continue;
        const currentText = type === 'body' ? meta.bodyText : meta.subjectText;
        const currentSourceHash = type === 'body' ? meta.bodyHash : meta.subjectHash;
        if (!currentSourceHash) continue;

        const resolved = resolveUsableTranslation({
            email: meta.email,
            type,
            targetLanguage,
            candidate: job,
            currentText,
            currentSourceHash,
            options: translationOptions,
        });
        if (resolved.usable) {
            readySet.add(job.emailId);
        }
    }

    // 过滤：跳过中文邮件 + 跳过已具备有效翻译/进行中任务的邮件
    const toTranslate = [];

    for (const email of emails) {
        const meta = emailMetaById.get(email.id);
        const text = meta?.bodyText || '';

        // 标题翻译独立于正文：正文为空/中文时标题仍可入队
        const needsSubject = Boolean(meta?.subjectText && !isMainlyChinese(meta.subjectText) && !subjectReadyEmailIds.has(email.id));

        // 正文为空或纯中文时跳过正文翻译，但标题仍可入队
        const bodySkipped = !text || isMainlyChinese(text);
        const needsBody = !bodySkipped && !bodyReadyEmailIds.has(email.id);

        if (!needsBody && !needsSubject) {
            if (email.updatedAt && !activeIds.has(email.id)) {
                verified.set(keyOf(email), { version:+new Date(email.updatedAt),
                    until:Math.min(+now+2*3600000,expiry.get(email.id) ?? Infinity) });
                while (verified.size > 10000) verified.delete(verified.keys().next().value);
            }
            continue;
        }
        const estimate = estimateTokens((needsBody ? text : '') + (needsSubject ? meta.subjectText : ''));
        if (estimate > budget.remaining) continue;
        budget.remaining -= estimate;

        toTranslate.push({
            email,
            text: bodySkipped ? '' : text,
            needsBody,
            needsSubject,
        });

        if (MAX_EMAILS_PER_RUN && toTranslate.length >= MAX_EMAILS_PER_RUN) break;
    }

    return toTranslate;
}

/**
 * 处理单个账户的邮件预翻译
 */
async function processAccountTranslation(account, budget) {
    console.log(`[TranslationPreloader] Processing account id=${account.id}`);

    const emailsToTranslate = await getEmailsToTranslate(account.id,budget);

    if (emailsToTranslate.length === 0) {
        console.log(`[TranslationPreloader] No emails need translation for account id=${account.id}`);
        return { translated: 0, skipped: 0 };
    }

    console.log(`[TranslationPreloader] Found ${emailsToTranslate.length} emails to translate`);

    let enqueuedCount = 0;
    let skippedCount = 0;

    for (const item of emailsToTranslate) {
        try {
            // 1) 预翻译正文（如果需要）- 入队异步任务，避免 cron 阻塞与 Nginx 超时
            if (item.needsBody !== false) {
                const result = await enqueueEmailBodyTranslation(item.email.id);
                if (result.success) {
                    console.log(`[TranslationPreloader] Enqueued body job#${result.jobId} status=${result.status} emailId=${item.email.id}`);
                    enqueuedCount++;
                } else {
                    skippedCount++;
                }
            }

            // 2) 预翻译主题（如果需要）
            if (item.needsSubject) {
                await new Promise(resolve => setTimeout(resolve, 50)); // 短延迟
                const subjectResult = await enqueueEmailSubjectTranslation(item.email.id);
                if (subjectResult.success) {
                    console.log(`[TranslationPreloader] Enqueued subject job#${subjectResult.jobId} status=${subjectResult.status} emailId=${item.email.id}`);
                }
            }

            // 延迟避免 API 限流
            await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_EMAILS_MS));

        } catch (error) {
            console.error(`[TranslationPreloader] Error translating email ${item.email.id}:`, error.message);
            skippedCount++;
        }
    }

    console.log(`[TranslationPreloader] Completed account id=${account.id}: ${enqueuedCount} enqueued, ${skippedCount} skipped`);
    return { translated: enqueuedCount, skipped: skippedCount };
}

/**
 * 处理所有账户的邮件预翻译（主入口）
 */
async function processAllAccounts() {
    console.log('[TranslationPreloader] Starting email pre-translation...');

    try {
        const accounts = await MailAccount.findAll({
            where: { isActive: true, removedAt: null },
        });

        if (accounts.length === 0) {
            console.log('[TranslationPreloader] No active accounts found');
            return;
        }

        let totalTranslated = 0;
        let totalSkipped = 0;

        const budget = scanBudget();
        const first = accountOffset % accounts.length;
        accountOffset = (first+1) % accounts.length;
        for (const account of [...accounts.slice(first),...accounts.slice(0,first)]) {
            if (budget.remaining <= 0 || budget.candidates <= 0) break;
            const result = await processAccountTranslation(account,budget);
            totalTranslated += result.translated;
            totalSkipped += result.skipped;
        }

        console.log(`[TranslationPreloader] ✅ All accounts processed: ${totalTranslated} translated, ${totalSkipped} skipped`);

    } catch (error) {
        console.error('[TranslationPreloader] Error:', error.message);
    }
}

/**
 * 处理单封邮件的预翻译（实时触发）
 * 在 imapSync.processMessage 创建邮件后调用
 * @param {Object} email - Email model 实例（必须包含 id, subject, body, htmlBody, folder, direction）
 */
async function processSingleEmail(email) {
    if (!email || !email.id) {
        console.warn('[TranslationPreloader] processSingleEmail: invalid email');
        return { skipped: true, reason: 'invalid_email' };
    }

    if (!isTranslationPreloadDirection(email.direction)) {
        return { skipped: true, reason: 'direction_out_of_scope' };
    }

    if (!isTranslationPreloadFolder(email.folder)) {
        return { skipped: true, reason: 'folder_out_of_scope' };
    }

    let enqueuedBody = false;
    let enqueuedSubject = false;

    // 入队主题翻译（独立于正文内容检查，正文为空时标题仍可能需要翻译）
    const subject = String(email.subject || '').trim();
    if (subject && !isMainlyChinese(subject)) {
        try {
            const subjectResult = await enqueueEmailSubjectTranslation(email.id);
            if (subjectResult.success) {
                console.log(`[TranslationPreloader] Real-time enqueued subject job#${subjectResult.jobId} emailId=${email.id}`);
                enqueuedSubject = true;
            }
        } catch (err) {
            console.error('[TranslationPreloader] Real-time subject enqueue error:', err.message);
        }
    }

    // 内容检查（仅影响正文翻译，标题翻译已独立入队；显式区分 HTML 与纯文本）
    const text = translationService.getTranslationInput(email);
    if (!text) {
        return { skipped: enqueuedSubject ? false : true, reason: enqueuedSubject ? undefined : 'empty_body', enqueuedBody, enqueuedSubject };
    }

    // 跳过纯中文内容
    if (isMainlyChinese(text)) {
        return { skipped: enqueuedSubject ? false : true, reason: enqueuedSubject ? undefined : 'chinese_content', enqueuedBody, enqueuedSubject };
    }

    // 入队正文翻译
    try {
        const bodyResult = await enqueueEmailBodyTranslation(email.id);
        if (bodyResult.success) {
            console.log(`[TranslationPreloader] Real-time enqueued body job#${bodyResult.jobId} emailId=${email.id}`);
            enqueuedBody = true;
        }
    } catch (err) {
        console.error('[TranslationPreloader] Real-time body enqueue error:', err.message);
    }

    return { skipped: false, enqueuedBody, enqueuedSubject };
}

module.exports = {
    processAllAccounts,
    processAccountTranslation,
    processSingleEmail,
    isMainlyChinese,
    isTranslationPreloadDirection,
    isTranslationPreloadFolder,
    resolvePreloaderLookbackDays,
    stripHtml,
    _internal: {
        getEmailsToTranslate,
    },
};
