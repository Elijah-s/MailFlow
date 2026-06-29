/**
 * AI Spam Filter Service
 * 
 * 使用 AI 分析垃圾邮件文件夹中的邮件，自动将误判的合法邮件移动到收件箱。
 * 触发时机：每次 IMAP 同步完成后自动执行。
 */

const fs = require('fs');
const { Email, MailAccount, EmailTicket } = require('../models');
const { Op } = require('sequelize');
const { logTokenUsage, estimateTokens } = require('./tokenUsageService');
const workloadScheduler = require('./workloadScheduler');
const { hideTicketsForSpam, restoreTicketsFromSpam } = require('../utils/spamTicketVisibility');
const { PROCESSING_EVENT_TYPES, recordProcessingEventsForEmail } = require('../utils/processingEvents');
const {
    buildRestoreFromSpamPatch,
    shouldApplyRestoredCategoryToTickets,
} = require('../utils/spamRestoreState');
// 复用 ai.js 中已验证的 endpoint 构建逻辑，避免各服务商 baseUrl 格式差异导致 404
const { resolveBaseUrl, buildChatCompletionsEndpoint, fetchWithTimeout } = require('../routes/ai');
// 复用单一事实源的 ai-config 路径，避免文件迁移后再次漂移（详见 runtimeConfigRepository）
const { CONFIG_FILES } = require('./runtimeConfigRepository');

// AI 配置文件路径（统一走 runtimeConfigRepository.CONFIG_FILES.ai）
const CONFIG_FILE = CONFIG_FILES.ai;

// 垃圾邮件文件夹关键词
const SPAM_FOLDER_KEYWORDS = ['垃圾', 'spam', 'junk'];

// 每次处理的最大邮件数（设为 0 表示不限制，流式处理所有未分析邮件）
const MAX_EMAILS_PER_RUN = 0;

// 高置信度阈值（超过此值自动移动）
const HIGH_CONFIDENCE_THRESHOLD = 0.8;

function isUnsubscribeOrStopContactEmail(email) {
    const subject = String(email?.subject || '').toLowerCase();
    const from = String(email?.from || '').toLowerCase();
    // Only inspect the beginning of the body/preview to reduce false positives from footer "unsubscribe" links.
    const bodyHead = String(email?.body || email?.preview || '').slice(0, 300).toLowerCase();
    const text = `${subject}\n${from}\n${bodyHead}`;

    const subjectOnlyPatterns = [
        /^\s*unsubscribe\s*$/,
        /^\s*退订\s*$/,
        /^\s*取消订阅\s*$/,
    ];

    if (subjectOnlyPatterns.some((re) => re.test(subject))) return true;

    // Common unsubscribe / stop-contact intents. These are treated as legitimate user requests.
    const patterns = [
        /\bopt\s*out\b/,
        /\bremove me\b/,
        /\bdo not email\b/,
        /\bdon't email\b/,
        /\bstop (emailing|contacting|sending)\b/,
        /please don'?t email/i,
        /退订/,
        /取消订阅/,
        /停止(发送|联系|邮件)/,
        /不要(再)?(发|发送|联系|邮件)/,
    ];

    return patterns.some((re) => re.test(text));
}

function shouldAutoCorrectUnsubscribeEmail(email) {
    if (!email) return false;
    if (!isUnsubscribeOrStopContactEmail(email)) return false;
    if (!isSpamFolder(String(email.folder || ''))) return false;

    const result = email.spamAnalysisResult || {};
    const wasAutoClosedAsSpam = email.category === 'spam' && email.status === 'resolved' && email.handlingStatus === 'on_hold';

    // Already handled by the deterministic rule.
    if (result.model === 'heuristic-unsubscribe' || result.provider === 'system') return false;

    // If it was auto-closed as spam, we should definitely correct it.
    if (wasAutoClosedAsSpam) return true;

    // Otherwise, correct if AI previously decided it's spam.
    if (email.spamAnalyzed === true && result.isLegitimate === false) return true;

    return false;
}

function buildUnsubscribeHeuristicResult() {
    return {
        isLegitimate: true,
        confidence: 0.99,
        reason: '用户退订/停止联系请求（规则命中，视为合法诉求）',
        analyzedAt: new Date().toISOString(),
        model: 'heuristic-unsubscribe',
        provider: 'system',
    };
}

/**
 * 加载 AI 配置
 */
function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const data = fs.readFileSync(CONFIG_FILE, 'utf8');
            return JSON.parse(data);
        }
    } catch (error) {
        console.error('[Spam Filter] Failed to load AI config:', error.message);
    }
    return { providers: [], featureAssignment: {} };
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
 * 构建 AI 分析提示词
 */
function buildAnalysisPrompt(email) {
    const bodyPreview = (email.body || email.preview || '').substring(0, 500);

    return `你是一个邮件分类助手，专门为AI音乐生成平台（类似Suno的服务）判断邮件是否为合法用户咨询。

请分析以下邮件：
- 发件人：${email.from}
- 主题：${email.subject}
- 正文摘要：${bodyPreview}

判断标准：
- 合法邮件：订阅咨询、支付问题、账户问题、功能反馈、技术支持请求、用户投诉、退款请求、**退订/停止联系/不要再发送邮件**（用户明确要求停止联系属于合法诉求，需要人工处理）
- 垃圾邮件：广告推销、钓鱼邮件、营销邮件、诈骗邮件、自动化批量发送、无意义内容

请严格以 JSON 格式回复（不要包含其他内容）：
{"isLegitimate": true, "confidence": 0.85, "reason": "这是一封用户咨询订阅服务的邮件"}

或

{"isLegitimate": false, "confidence": 0.95, "reason": "这是一封广告推销邮件"}`;
}

/**
 * 封装单次 AI 调用逻辑
 */
async function tryAnalyzeWithProvider(email, provider, model) {
    if (!provider || !provider.apiKey) {
        throw new Error('Provider not configured or missing API key');
    }

    const prompt = buildAnalysisPrompt(email);

    // 复用 ai.js 中的 endpoint 构建逻辑（处理 Docker 环境 + 各类 baseUrl 格式）
    const endpoint = buildChatCompletionsEndpoint(provider.baseUrl);

    const requestBody = {
        model: model,
        messages: [
            { role: 'user', content: prompt }
        ],
        temperature: 0.1, // 低温度以获得更一致的结果
    };

    // 根据服务商配置决定是否发送 max_tokens
    if (provider.sendMaxTokens !== false) {
        requestBody.max_tokens = 200;
    }

    const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${provider.apiKey}`
        },
        body: JSON.stringify(requestBody),
    }, 30000);

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`AI API error: ${response.status} - ${errorText}`);
    }

    const data = await response.json();

    // 提取回复内容（支持 OpenAI 和 Gemini 格式）
    let content = data.choices?.[0]?.message?.content;
    if (!content) {
        // Gemini 格式
        content = data.response?.candidates?.[0]?.content?.parts?.[0]?.text;
    }

    if (!content) {
        throw new Error('No content in AI response');
    }

    // 解析 JSON 结果
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
        throw new Error('No JSON found in AI response: ' + content.substring(0, 100));
    }

    const result = JSON.parse(jsonMatch[0]);

    // 记录 token 消耗
    const promptEst = estimateTokens(prompt);
    const completionEst = estimateTokens(content);
    logTokenUsage({
        feature: 'spam_filter',
        providerId: provider.id || provider.name,
        model,
        promptTokens: promptEst,
        completionTokens: completionEst,
        totalTokens: promptEst + completionEst,
        emailId: email.id,
    });

    return {
        isLegitimate: Boolean(result.isLegitimate),
        confidence: Number(result.confidence) || 0.5,
        reason: String(result.reason || ''),
        analyzedAt: new Date().toISOString(),
        model: model,
        provider: provider.name
    };
}

/**
 * 调用 AI 分析邮件
 */
async function analyzeEmailWithAI(email) {
    // Deterministic heuristic override to reduce cross-model inconsistency.
    // If the user clearly requests unsubscribe/stop-contact, treat as legitimate.
    if (isUnsubscribeOrStopContactEmail(email)) {
        return buildUnsubscribeHeuristicResult();
    }

    const aiConfig = loadConfig();
    const candidates = workloadScheduler.resolveConfiguredFeatureCandidates(aiConfig, 'spamFilter', {
        fallbackFeatureKeys: ['analysis', 'translation'],
    });
    if (!candidates.length) {
        console.log('[Spam Filter] No AI provider configured, skipping analysis');
        return { deferred: true, reasonCode: 'not_configured' };
    }

    try {
        return await workloadScheduler.runFeature('spam_filter', {
            candidates,
            run: async ({ provider, model }) => tryAnalyzeWithProvider(email, provider, model),
        });
    } catch (err) {
        if (workloadScheduler.isBusyError(err)) {
            return {
                deferred: true,
                reasonCode: err.reason || 'busy',
                code: err.code,
                providerId: err.providerId || null,
                model: err.model || null,
            };
        }
        console.error(`[Spam Filter] Provider execution failed: ${err.message}`);
        return {
            deferred: true,
            reasonCode: 'provider_failure',
            error: err.message,
        };
    }
}

/**
 * 判断文件夹是否为垃圾邮件文件夹
 */
function isSpamFolder(folderName) {
    const lower = folderName.toLowerCase();
    return SPAM_FOLDER_KEYWORDS.some(keyword => lower.includes(keyword));
}

/**
 * 获取收件箱文件夹名称
 */
function getInboxFolder(account) {
    // 从账户的 folders 列表中查找收件箱
    const folders = account.folders || [];
    const inboxFolder = folders.find(f =>
        f.toLowerCase() === 'inbox' ||
        f.includes('收件') ||
        f.toLowerCase() === '收件箱'
    );
    return inboxFolder || 'INBOX';
}

function buildNonSpamFolderWhere() {
    return {
        [Op.and]: [
            { [Op.notILike]: '%spam%' },
            { [Op.notILike]: '%junk%' },
            { [Op.notILike]: '%垃圾%' },
        ],
    };
}

async function markEmailAsSpamAndHideTickets(email, { note, now = new Date() } = {}) {
    await email.update({
        category: 'spam',
        handlingStatus: 'on_hold',
        isReplied: true,
        status: 'resolved',
    });

    const result = await hideTicketsForSpam({
        emailId: email.id,
        now,
        note,
    });

    await recordProcessingEventsForEmail({
        emailId: email.id,
        actorUserId: null,
        eventType: PROCESSING_EVENT_TYPES.MARKED_SPAM,
        eventAt: now,
        metadata: {
            source: 'spam_filter',
            note: note || null,
        },
    });

    return result;
}

async function restoreLegitimateEmailToInbox(email, inboxFolder, { note, now = new Date() } = {}) {
    const patch = buildRestoreFromSpamPatch(email, { inboxFolder });

    await email.update(patch);

    const result = await restoreTicketsFromSpam({
        emailId: email.id,
        receivedAt: email.receivedAt || now,
        now,
        note,
    });

    await recordProcessingEventsForEmail({
        emailId: email.id,
        actorUserId: null,
        eventType: PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
        eventAt: now,
        metadata: {
            source: 'spam_filter',
            inboxFolder,
            note: note || null,
        },
    });

    return result;
}

/**
 * 处理单个账户的垃圾邮件
 */
async function processAccountSpam(account) {
    console.log(`[Spam Filter] Processing account: ${account.email}`);

    // 查询未分析的垃圾邮件
    const spamEmails = await Email.findAll({
        where: {
            accountId: account.id,
            spamAnalyzed: { [Op.ne]: true },
            folder: {
                [Op.or]: SPAM_FOLDER_KEYWORDS.map(k => ({
                    [Op.iLike]: `%${k}%`
                }))
            }
        },
        order: [['receivedAt', 'DESC']],
        // 流式处理：不限制数量（MAX_EMAILS_PER_RUN = 0 时不设 limit）
        ...(MAX_EMAILS_PER_RUN > 0 ? { limit: MAX_EMAILS_PER_RUN } : {})
    });

    if (spamEmails.length === 0) {
        console.log(`[Spam Filter] No unanalyzed spam emails for ${account.email}`);
        // Even if there are no pending spam emails, we still want to correct deterministic
        // unsubscribe/stop-contact emails that were previously misclassified.
        const corrected = await autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account);
        return { analyzed: 0, moved: corrected.moved, deferred: 0 };
    }

    console.log(`[Spam Filter] Found ${spamEmails.length} unanalyzed spam emails`);

    let analyzedCount = 0;
    let movedCount = 0;
    let deferredCount = 0;

    // 本地模式：只更新数据库，不操作源邮箱 IMAP 服务器
    const inboxFolder = getInboxFolder(account);

    for (const email of spamEmails) {
        try {
            // 去重检查：如果收件箱已有相同 messageId 的邮件，跳过分析
            if (email.messageId) {
                const duplicateInInbox = await Email.findOne({
                    where: {
                        id: { [Op.ne]: email.id },
                        accountId: account.id,
                        messageId: email.messageId,
                        folder: buildNonSpamFolderWhere(),
                    }
                });

                if (duplicateInInbox) {
                    console.log(`[Spam Filter] ⏭️ Skipping duplicate (already in ${duplicateInInbox.folder}): ${email.subject?.substring(0, 40)}...`);
                    await email.update({
                        spamAnalyzed: true,
                        spamAnalysisResult: {
                            isLegitimate: false,
                            confidence: 1.0,
                            reason: `重复邮件：收件箱已存在相同邮件 (ID: ${duplicateInInbox.id})`,
                            analyzedAt: new Date().toISOString(),
                            model: 'dedup-check',
                            provider: 'system'
                        }
                    });
                    await markEmailAsSpamAndHideTickets(email, {
                        note: `[系统自动隐藏] 垃圾邮件 - dedup-check 命中收件箱邮件 ID ${duplicateInInbox.id}`,
                    });
                    analyzedCount++;
                    continue;
                }
            }

            console.log(`[Spam Filter] Analyzing: ${email.subject?.substring(0, 50)}...`);

            const analysisResult = await analyzeEmailWithAI(email);

            if (analysisResult?.deferred) {
                deferredCount++;
                console.log(`[Spam Filter] Deferred email ${email.id}: ${analysisResult.reasonCode || 'unknown'}`);
                continue;
            }

            analyzedCount++;

            // 更新分析结果
            await email.update({
                spamAnalyzed: true,
                spamAnalysisResult: analysisResult
            });

            console.log(`[Spam Filter] Result: ${analysisResult.isLegitimate ? 'legitimate' : 'spam'} (${Math.round(analysisResult.confidence * 100)}%) - ${analysisResult.reason}`);

            // 高置信度的合法邮件：仅更新本地数据库 folder 字段（不操作源邮箱）
            if (analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                console.log(`[Spam Filter] Marking as inbox (local only): ${email.subject?.substring(0, 50)}...`);
                await restoreLegitimateEmailToInbox(email, inboxFolder, {
                    note: `[系统恢复] 垃圾箱邮件 AI 判定为非垃圾，恢复到收件箱（置信度 ${Math.round(analysisResult.confidence * 100)}%）`,
                });
                movedCount++;
                console.log(`[Spam Filter] ✅ Local folder updated to ${inboxFolder}`);
            }

            // 高置信度的垃圾邮件：自动结案（分类=spam，状态=挂起）
            if (!analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                console.log(`[Spam Filter] Auto-closing spam: ${email.subject?.substring(0, 50)}...`);
                await markEmailAsSpamAndHideTickets(email, {
                    note: `[系统自动隐藏] 垃圾邮件 - AI判定置信度${Math.round(analysisResult.confidence * 100)}%`,
                });

                console.log(`[Spam Filter] ✅ Spam email auto-closed`);
            }

            // 添加延迟避免 API 限流
            await new Promise(resolve => setTimeout(resolve, 500));

        } catch (error) {
            console.error(`[Spam Filter] Error processing email ${email.id}:`, error.message);
        }
    }

    const corrected = await autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account);
    movedCount += corrected.moved;

    console.log(`[Spam Filter] ✅ Completed ${account.email}: ${analyzedCount} analyzed, ${movedCount} moved (local only), ${deferredCount} deferred`);
    return { analyzed: analyzedCount, moved: movedCount, deferred: deferredCount };
}

async function autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account) {
    const inboxFolder = getInboxFolder(account);

    const candidates = await Email.findAll({
        where: {
            accountId: account.id,
            folder: {
                [Op.or]: SPAM_FOLDER_KEYWORDS.map(k => ({
                    [Op.iLike]: `%${k}%`
                }))
            },
            spamAnalyzed: true,
        },
        order: [['receivedAt', 'DESC']],
        limit: 200,
    });

    if (!candidates.length) return { moved: 0 };

    let moved = 0;

    for (const email of candidates) {
        try {
            if (!shouldAutoCorrectUnsubscribeEmail(email)) continue;

            console.log(`[Spam Filter] ♻️ Auto-correcting unsubscribe email: ${email.subject?.substring(0, 50)}...`);

            const patch = {
                spamAnalyzed: true,
                spamAnalysisResult: buildUnsubscribeHeuristicResult(),
                ...buildRestoreFromSpamPatch(email, {
                    inboxFolder,
                    restoredCategory: 'unsubscribe',
                }),
            };

            await email.update(patch);

            const restoreResult = await restoreTicketsFromSpam({
                emailId: email.id,
                receivedAt: email.receivedAt,
                note: '[系统恢复] 垃圾邮件中的退订/停止联系请求被识别为合法诉求，恢复工单可见状态',
            });

            await recordProcessingEventsForEmail({
                emailId: email.id,
                actorUserId: null,
                eventType: PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
                eventAt: new Date(),
                metadata: {
                    source: 'unsubscribe_auto_correct',
                },
            });

            if (shouldApplyRestoredCategoryToTickets(email, restoreResult)) {
                await EmailTicket.update(
                    { category: 'unsubscribe' },
                    { where: { id: restoreResult.ticketIds } }
                );
            }

            moved++;
            console.log(`[Spam Filter] ✅ Corrected: moved to ${inboxFolder}`);
        } catch (error) {
            console.error(`[Spam Filter] Error correcting email ${email.id}:`, error.message);
        }
    }

    return { moved };
}

/**
 * 处理所有账户的垃圾邮件（主入口）
 */
async function processAllAccounts() {
    console.log('[Spam Filter] Starting spam filter for all accounts...');

    try {
        const accounts = await MailAccount.findAll({ where: { isActive: true } });

        if (accounts.length === 0) {
            console.log('[Spam Filter] No active accounts found');
            return;
        }

        let totalAnalyzed = 0;
        let totalMoved = 0;
        let totalDeferred = 0;

        for (const account of accounts) {
            const result = await processAccountSpam(account);
            totalAnalyzed += result.analyzed;
            totalMoved += result.moved;
            totalDeferred += result.deferred || 0;
        }

        console.log(`[Spam Filter] ✅ All accounts processed: ${totalAnalyzed} analyzed, ${totalMoved} moved, ${totalDeferred} deferred`);
        return { analyzed: totalAnalyzed, moved: totalMoved, deferred: totalDeferred };

    } catch (error) {
        console.error('[Spam Filter] Error:', error.message);
        return { analyzed: 0, moved: 0, deferred: 0, error: error.message };
    }
}

/**
 * 获取待分析的垃圾邮件总数
 */
async function getPendingSpamCount() {
    try {
        const count = await Email.count({
            where: {
                spamAnalyzed: { [Op.ne]: true },
                folder: {
                    [Op.or]: SPAM_FOLDER_KEYWORDS.map(k => ({
                        [Op.iLike]: `%${k}%`
                    }))
                }
            }
        });
        return count;
    } catch (error) {
        console.error('[Spam Filter] Error counting pending emails:', error.message);
        return 0;
    }
}

/**
 * 处理所有账户的垃圾邮件（带进度回调）
 * @param {Function} progressCallback - 进度回调 (current, total, email) => void
 * @returns {Promise<{analyzed: number, moved: number}>}
 */
async function processAllAccountsWithProgress(progressCallback) {
    console.log('[Spam Filter] Starting spam filter with progress tracking...');

    try {
        const accounts = await MailAccount.findAll({ where: { isActive: true } });

        if (accounts.length === 0) {
            console.log('[Spam Filter] No active accounts found');
            return { analyzed: 0, moved: 0, deferred: 0, total: 0 };
        }

        // 计算待分析总数
        const totalPending = await getPendingSpamCount();

        if (totalPending === 0) {
            console.log('[Spam Filter] No unanalyzed spam emails');
            return { analyzed: 0, moved: 0, deferred: 0, total: 0 };
        }

        let totalAnalyzed = 0;
        let totalMoved = 0;
        let totalDeferred = 0;
        let currentProgress = 0;

        for (const account of accounts) {
            const result = await processAccountSpamWithProgress(account, (emailInfo) => {
                currentProgress++;
                if (progressCallback) {
                    progressCallback({
                        current: currentProgress,
                        total: totalPending,
                        email: emailInfo
                    });
                }
            });
            totalAnalyzed += result.analyzed;
            totalMoved += result.moved;
            totalDeferred += result.deferred || 0;
        }

        console.log(`[Spam Filter] ✅ All accounts processed: ${totalAnalyzed} analyzed, ${totalMoved} moved, ${totalDeferred} deferred`);
        return { analyzed: totalAnalyzed, moved: totalMoved, deferred: totalDeferred, total: totalPending };

    } catch (error) {
        console.error('[Spam Filter] Error:', error.message);
        return { analyzed: 0, moved: 0, deferred: 0, total: 0, error: error.message };
    }
}

/**
 * 处理单个账户的垃圾邮件（带进度回调）
 */
async function processAccountSpamWithProgress(account, onEmailProcessed) {
    console.log(`[Spam Filter] Processing account: ${account.email}`);

    const spamEmails = await Email.findAll({
        where: {
            accountId: account.id,
            spamAnalyzed: { [Op.ne]: true },
            folder: {
                [Op.or]: SPAM_FOLDER_KEYWORDS.map(k => ({
                    [Op.iLike]: `%${k}%`
                }))
            }
        },
        order: [['receivedAt', 'DESC']],
        ...(MAX_EMAILS_PER_RUN > 0 ? { limit: MAX_EMAILS_PER_RUN } : {})
    });

    if (spamEmails.length === 0) {
        console.log(`[Spam Filter] No unanalyzed spam emails for ${account.email}`);
        const corrected = await autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account);
        return { analyzed: 0, moved: corrected.moved, deferred: 0 };
    }

    console.log(`[Spam Filter] Found ${spamEmails.length} unanalyzed spam emails`);

    let analyzedCount = 0;
    let movedCount = 0;
    let deferredCount = 0;
    const inboxFolder = getInboxFolder(account);

    for (const email of spamEmails) {
        try {
            // 去重检查
            if (email.messageId) {
                const duplicateInInbox = await Email.findOne({
                    where: {
                        id: { [Op.ne]: email.id },
                        accountId: account.id,
                        messageId: email.messageId,
                        folder: buildNonSpamFolderWhere(),
                    }
                });

                if (duplicateInInbox) {
                    console.log(`[Spam Filter] ⏭️ Skipping duplicate: ${email.subject?.substring(0, 40)}...`);
                    await email.update({
                        spamAnalyzed: true,
                        spamAnalysisResult: {
                            isLegitimate: false,
                            confidence: 1.0,
                            reason: `重复邮件：收件箱已存在相同邮件 (ID: ${duplicateInInbox.id})`,
                            analyzedAt: new Date().toISOString(),
                            model: 'dedup-check',
                            provider: 'system'
                        }
                    });
                    await markEmailAsSpamAndHideTickets(email, {
                        note: `[系统自动隐藏] 垃圾邮件 - dedup-check 命中收件箱邮件 ID ${duplicateInInbox.id}`,
                    });
                    analyzedCount++;
                    if (onEmailProcessed) {
                        onEmailProcessed({
                            id: email.id,
                            subject: email.subject,
                            sender: email.from,
                            isSpam: true,
                            isDuplicate: true
                        });
                    }
                    continue;
                }
            }

            console.log(`[Spam Filter] Analyzing: ${email.subject?.substring(0, 50)}...`);

            const analysisResult = await analyzeEmailWithAI(email);

            if (analysisResult?.deferred) {
                deferredCount++;
                console.log(`[Spam Filter] Deferred email ${email.id}: ${analysisResult.reasonCode || 'unknown'}`);
                if (onEmailProcessed) {
                    onEmailProcessed({
                        id: email.id,
                        subject: email.subject,
                        sender: email.from,
                        deferred: true,
                        reason: analysisResult.reasonCode || analysisResult.error || 'deferred',
                    });
                }
                continue;
            }

            analyzedCount++;

            await email.update({
                spamAnalyzed: true,
                spamAnalysisResult: analysisResult
            });

            let wasMoved = false;
            if (analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                console.log(`[Spam Filter] Marking as inbox: ${email.subject?.substring(0, 50)}...`);
                await restoreLegitimateEmailToInbox(email, inboxFolder, {
                    note: `[系统恢复] 垃圾箱邮件 AI 判定为非垃圾，恢复到收件箱（置信度 ${Math.round(analysisResult.confidence * 100)}%）`,
                });
                movedCount++;
                wasMoved = true;
                console.log(`[Spam Filter] ✅ Local folder updated to ${inboxFolder}`);
            }

            // 高置信度的垃圾邮件：自动结案
            if (!analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                console.log(`[Spam Filter] Auto-closing spam: ${email.subject?.substring(0, 50)}...`);
                await markEmailAsSpamAndHideTickets(email, {
                    note: `[系统自动隐藏] 垃圾邮件 - AI判定置信度${Math.round(analysisResult.confidence * 100)}%`,
                });

                console.log(`[Spam Filter] ✅ Spam email auto-closed`);
            }

            console.log(`[Spam Filter] Result: ${analysisResult.isLegitimate ? 'legitimate' : 'spam'} (${Math.round(analysisResult.confidence * 100)}%)`);

            if (onEmailProcessed) {
                onEmailProcessed({
                    id: email.id,
                    subject: email.subject,
                    sender: email.from,
                    isSpam: !analysisResult.isLegitimate,
                    confidence: analysisResult.confidence,
                    reason: analysisResult.reason,
                    wasMoved
                });
            }

            // 延迟避免 API 限流
            await new Promise(resolve => setTimeout(resolve, 500));

        } catch (error) {
            console.error(`[Spam Filter] Error processing email ${email.id}:`, error.message);
        }
    }

    const corrected = await autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account);
    movedCount += corrected.moved;

    console.log(`[Spam Filter] ✅ Completed ${account.email}: ${analyzedCount} analyzed, ${movedCount} moved, ${deferredCount} deferred`);
    return { analyzed: analyzedCount, moved: movedCount, deferred: deferredCount };
}

/**
 * 补处理已分析但未结案的垃圾邮件
 * 用于一次性处理历史数据
 */
async function closeExistingAnalyzedSpam() {
    console.log('[Spam Filter] Closing existing analyzed spam emails...');

    try {
        // 查找：已分析为垃圾邮件，但未设置 category='spam' 或未设置 handlingStatus='on_hold' 的邮件
        const spamEmails = await Email.findAll({
            where: {
                spamAnalyzed: true,
                folder: {
                    [Op.or]: SPAM_FOLDER_KEYWORDS.map(k => ({
                        [Op.iLike]: `%${k}%`
                    }))
                },
                [Op.or]: [
                    { category: { [Op.is]: null } },
                    { category: { [Op.ne]: 'spam' } },
                    { handlingStatus: { [Op.is]: null } },
                    { handlingStatus: { [Op.ne]: 'on_hold' } }
                ]
            }
        });

        if (spamEmails.length === 0) {
            console.log('[Spam Filter] No existing analyzed spam emails need closing');
            return { closed: 0 };
        }

        console.log(`[Spam Filter] Found ${spamEmails.length} analyzed spam emails to close`);

        let closedCount = 0;

        for (const email of spamEmails) {
            // 检查分析结果确认是垃圾邮件
            const result = email.spamAnalysisResult;
            if (!result || result.isLegitimate === true) {
                // 如果是合法邮件或无分析结果，跳过
                continue;
            }

            // 只处理高置信度的垃圾邮件
            if (result.confidence && result.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                await markEmailAsSpamAndHideTickets(email, {
                    note: '[历史回补隐藏] 垃圾箱邮件已分析为垃圾邮件，回补隐藏关联工单',
                });
                closedCount++;
                console.log(`[Spam Filter] ✅ Closed: ${email.subject?.substring(0, 50)}...`);
            }
        }

        console.log(`[Spam Filter] ✅ Batch close completed: ${closedCount} emails closed`);
        return { closed: closedCount };

    } catch (error) {
        console.error('[Spam Filter] Error closing existing spam:', error.message);
        return { closed: 0, error: error.message };
    }
}

module.exports = {
    processAllAccounts,
    processAllAccountsWithProgress,
    processAccountSpam,
    analyzeEmailWithAI,
    isSpamFolder,
    getPendingSpamCount,
    closeExistingAnalyzedSpam,
    HIGH_CONFIDENCE_THRESHOLD,
    _internal: {
        isUnsubscribeOrStopContactEmail,
        buildUnsubscribeHeuristicResult,
        isFailoverError,
        buildAnalysisPrompt,
        tryAnalyzeWithProvider,
        restoreLegitimateEmailToInbox,
        autoCorrectPreviouslyMisclassifiedUnsubscribeEmails,
        shouldAutoCorrectUnsubscribeEmail,
    },
};
