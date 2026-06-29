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

const { Email, MailAccount, TranslationCache } = require('../models');
const { Op } = require('sequelize');
const translationService = require('./translationService');
const translationJobs = require('./translationJobs');

// 每次处理的最大邮件数（0 表示不限制）
const MAX_EMAILS_PER_RUN = Number.isFinite(Number(process.env.TRANSLATION_PRELOADER_MAX_EMAILS_PER_RUN))
    ? Math.max(0, Number(process.env.TRANSLATION_PRELOADER_MAX_EMAILS_PER_RUN))
    : 50;

// 每封邮件处理间隔（毫秒）
const DELAY_BETWEEN_EMAILS_MS = Number.isFinite(Number(process.env.TRANSLATION_PRELOADER_DELAY_MS))
    ? Math.max(0, Number(process.env.TRANSLATION_PRELOADER_DELAY_MS))
    : 1000;

// 预翻译回填窗口（天）：用于覆盖“已存在但尚未预翻译”的邮件
const LOOKBACK_DAYS = Number.isFinite(Number(process.env.TRANSLATION_PRELOADER_LOOKBACK_DAYS))
    ? Math.max(1, Number(process.env.TRANSLATION_PRELOADER_LOOKBACK_DAYS))
    : 30;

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
    'spam',
    'junk',
    '垃圾',
    'trash',
    'deleted',
    'bin',
    '已删除',
    '垃圾箱',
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
 * 支持“回填”：翻译最近一段时间内的未翻译邮件（cron 每 5 分钟执行一次）
 */
async function getEmailsToTranslate(accountId) {
    const lookbackCutoff = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
    const now = new Date();
    const candidateLimit = Math.min((MAX_EMAILS_PER_RUN || 100) * 6, 500);

    // 查询新同步的、在目标文件夹中的往来邮件。outgoing 也预翻译，避免客服展开已发记录时才等待模型。
    const emails = await Email.findAll({
        where: {
            accountId,
            direction: { [Op.in]: ['incoming', 'outgoing'] },
            receivedAt: { [Op.gte]: lookbackCutoff },
            folder: {
                [Op.or]: [
                    // 收件箱
                    { [Op.iLike]: '%inbox%' },
                    { [Op.iLike]: '%收件箱%' },
                    // 垃圾邮件
                    { [Op.iLike]: '%spam%' },
                    { [Op.iLike]: '%junk%' },
                    { [Op.iLike]: '%垃圾%' },
                    // 回收站/已删除（部分邮箱把“垃圾邮件/垃圾箱”混用）
                    { [Op.iLike]: '%trash%' },
                    { [Op.iLike]: '%deleted%' },
                    { [Op.iLike]: '%bin%' },
                    { [Op.iLike]: '%已删除%' },
                    { [Op.iLike]: '%垃圾箱%' },
                    // 已发/发件箱
                    { [Op.iLike]: '%sent%' },
                    { [Op.iLike]: '%已发送%' },
                    { [Op.iLike]: '%已发%' },
                    { [Op.iLike]: '%发件箱%' },
                ]
            }
        },
        attributes: ['id', 'subject', 'body', 'htmlBody', 'folder', 'direction', 'receivedAt'],
        order: [['receivedAt', 'DESC']],
        limit: candidateLimit
    });

    if (emails.length === 0) return [];

    const emailIds = emails.map(e => e.id);

    // 批量读取缓存：正文（structured）与主题（simple）
    const caches = await TranslationCache.findAll({
        where: {
            emailId: { [Op.in]: emailIds },
            [Op.or]: [
                { expiresAt: null },
                { expiresAt: { [Op.gt]: now } },
            ],
            // Ignore "placeholder error" caches; otherwise UI will hide them, and preloader would never re-translate.
            translation: { [Op.notILike]: '%[Translation Error:%' },
        },
        attributes: ['emailId', 'isStructured'],
    });

    const bodyCachedEmailIds = new Set();
    const subjectCachedEmailIds = new Set();
    for (const cache of caches) {
        if (cache.isStructured) bodyCachedEmailIds.add(cache.emailId);
        else subjectCachedEmailIds.add(cache.emailId);
    }

    // 过滤：跳过中文邮件 + 跳过已缓存
    const toTranslate = [];

    for (const email of emails) {
        // 使用与前端完全相同的文本获取方式：优先 htmlBody，然后 body
        const rawBody = email.htmlBody || email.body || '';
        const text = stripHtml(rawBody).trim();

        // 标题翻译独立于正文：正文为空/中文时标题仍可入队
        const needsSubject = Boolean(email.subject && email.subject.trim() && !isMainlyChinese(email.subject) && !subjectCachedEmailIds.has(email.id));

        // 正文为空或纯中文时跳过正文翻译，但标题仍可入队
        const bodySkipped = !text || isMainlyChinese(text);
        const needsBody = !bodySkipped && !bodyCachedEmailIds.has(email.id);

        if (!needsBody && !needsSubject) continue;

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
async function processAccountTranslation(account) {
    console.log(`[TranslationPreloader] Processing account: ${account.email}`);

    const emailsToTranslate = await getEmailsToTranslate(account.id);

    if (emailsToTranslate.length === 0) {
        console.log(`[TranslationPreloader] No emails need translation for ${account.email}`);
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
                    console.log(`[TranslationPreloader] 📥 Enqueued body job#${result.jobId} (${result.status}): ${item.email.subject?.substring(0, 40)}...`);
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
                    console.log(`[TranslationPreloader] 📥 Enqueued subject job#${subjectResult.jobId} (${subjectResult.status}): ${item.email.subject?.substring(0, 40)}...`);
                }
            }

            // 延迟避免 API 限流
            await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_EMAILS_MS));

        } catch (error) {
            console.error(`[TranslationPreloader] Error translating email ${item.email.id}:`, error.message);
            skippedCount++;
        }
    }

    console.log(`[TranslationPreloader] ✅ Completed ${account.email}: ${enqueuedCount} enqueued, ${skippedCount} skipped`);
    return { translated: enqueuedCount, skipped: skippedCount };
}

/**
 * 处理所有账户的邮件预翻译（主入口）
 */
async function processAllAccounts() {
    console.log('[TranslationPreloader] Starting email pre-translation...');

    try {
        const accounts = await MailAccount.findAll({ where: { isActive: true } });

        if (accounts.length === 0) {
            console.log('[TranslationPreloader] No active accounts found');
            return;
        }

        let totalTranslated = 0;
        let totalSkipped = 0;

        for (const account of accounts) {
            const result = await processAccountTranslation(account);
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
                console.log(`[TranslationPreloader] 🚀 Real-time enqueued subject job#${subjectResult.jobId}: ${subject.substring(0, 30)}...`);
                enqueuedSubject = true;
            }
        } catch (err) {
            console.error('[TranslationPreloader] Real-time subject enqueue error:', err.message);
        }
    }

    // 内容检查（仅影响正文翻译，标题翻译已独立入队）
    const rawBody = email.htmlBody || email.body || '';
    const text = stripHtml(rawBody).trim();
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
            console.log(`[TranslationPreloader] 🚀 Real-time enqueued body job#${bodyResult.jobId}: ${String(email.subject || '').substring(0, 30)}...`);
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
    stripHtml,
};
