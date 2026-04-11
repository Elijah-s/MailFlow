/**
 * AI Spam Filter Service
 * 
 * 使用 AI 分析垃圾邮件文件夹中的邮件，自动将误判的合法邮件移动到收件箱。
 * 触发时机：每次 IMAP 同步完成后自动执行。
 */

const fs = require('fs');
const path = require('path');
const { Email, MailAccount, EmailTicket, sequelize } = require('../models');
const { Op } = require('sequelize');
const { logTokenUsage, estimateTokens } = require('./tokenUsageService');
// 复用 ai.js 中已验证的 endpoint 构建逻辑，避免各服务商 baseUrl 格式差异导致 404
const { resolveBaseUrl, buildChatCompletionsEndpoint } = require('../routes/ai');

// AI 配置文件路径（与 ai.js 保持一致）
const CONFIG_FILE = path.join(__dirname, '../ai-config.json');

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
 * 获取用于垃圾邮件分析的 AI 服务商
 * 返回格式: { primary: { provider, model }, fallback: { provider, model } }
 */
function getAnalysisProvider() {
    const config = loadConfig();

    let primary = null;
    let fallback = null;

    // 优先使用 spamFilter 配置
    const spamFilterConfig = config.featureAssignment?.spamFilter;
    if (spamFilterConfig?.providerId) {
        const provider = config.providers.find(p => p.id === spamFilterConfig.providerId && p.isActive !== false);
        if (provider) {
            primary = { provider, model: spamFilterConfig.model || provider.models?.[0] };
        } else {
            // 如果指定的 provider 被禁用，记录警告
            const disabledProvider = config.providers.find(p => p.id === spamFilterConfig.providerId);
            if (disabledProvider && disabledProvider.isActive === false) {
                console.warn(`[Spam Filter] Configured provider "${disabledProvider.name}" is disabled, looking for alternatives...`);
            }
        }

        // 只有在显式配置了 spamFilter 时才检查 fallback
        if (spamFilterConfig.fallbackProviderId) {
            const fallbackProvider = config.providers.find(p => p.id === spamFilterConfig.fallbackProviderId && p.isActive !== false);
            if (fallbackProvider) {
                fallback = {
                    provider: fallbackProvider,
                    model: spamFilterConfig.fallbackModel || fallbackProvider.models?.[0]
                };
            }
        }
    }

    // 如果没有找到显式配置的 primary，尝试 fallback 逻辑 (analysis -> translation -> active)
    // 注意：这种自动 fallback 得到的只有 primary，没有 secondary fallback
    if (!primary) {
        // 其次使用 analysis 配置
        const analysisConfig = config.featureAssignment?.analysis;
        if (analysisConfig?.providerId && analysisConfig?.enabled !== false) {
            const provider = config.providers.find(p => p.id === analysisConfig.providerId && p.isActive !== false);
            if (provider) {
                primary = { provider, model: analysisConfig.model || provider.models?.[0] };
            }
        }
    }

    if (!primary) {
        // 再次使用 translation 配置
        const translationConfig = config.featureAssignment?.translation;
        if (translationConfig?.providerId) {
            const provider = config.providers.find(p => p.id === translationConfig.providerId && p.isActive !== false);
            if (provider) {
                primary = { provider, model: translationConfig.model || provider.models?.[0] };
            }
        }
    }

    if (!primary) {
        // 最后使用第一个启用且有 apiKey 的服务商
        const activeProvider = config.providers.find(p => p.apiKey && p.isActive !== false);
        if (activeProvider) {
            primary = { provider: activeProvider, model: activeProvider.models?.[0] };
        }
    }

    return { primary, fallback };
}

/**
 * 构建 AI 分析提示词
 */
function buildAnalysisPrompt(email) {
    const bodyPreview = (email.body || email.preview || '').substring(0, 500);

    return `你是一个邮件分类助手，负责判断邮件是否为合法用户咨询。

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

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${provider.apiKey}`
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(30000) // 30秒超时
    });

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

    const providers = getAnalysisProvider();
    if (!providers.primary) {
        console.log('[Spam Filter] No AI provider configured, skipping analysis');
        return null;
    }

    const { primary, fallback } = providers;

    try {
        // 1. Try Primary
        return await tryAnalyzeWithProvider(email, primary.provider, primary.model);
    } catch (primaryErr) {
        // 2. Check Failover
        const canFailover = fallback && fallback.provider && isFailoverError(primaryErr);

        if (!canFailover) {
            console.error(`[Spam Filter] Primary provider failed: ${primaryErr.message}`);
            return null; // Don't throw, just return null so we skip this email but continue processing calls
        }

        console.warn(`[Spam Filter] Primary provider failed (${primaryErr.message}), switching to fallback: ${fallback.provider.name}`);

        // 3. Try Fallback
        try {
            const result = await tryAnalyzeWithProvider(email, fallback.provider, fallback.model);
            result.usedFallback = true;
            return result;
        } catch (fallbackErr) {
            console.error(`[Spam Filter] Fallback provider also failed: ${fallbackErr.message}`);
            return null;
        }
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
        return { analyzed: 0, moved: corrected.moved };
    }

    console.log(`[Spam Filter] Found ${spamEmails.length} unanalyzed spam emails`);

    let analyzedCount = 0;
    let movedCount = 0;

    // 本地模式：只更新数据库，不操作源邮箱 IMAP 服务器
    const inboxFolder = getInboxFolder(account);

    for (const email of spamEmails) {
        try {
            // 去重检查：如果收件箱已有相同 messageId 的邮件，跳过分析
            if (email.messageId) {
                const duplicateInInbox = await Email.findOne({
                    where: {
                        accountId: account.id,
                        messageId: email.messageId,
                        folder: {
                            [Op.and]: [
                                { [Op.notILike]: '%spam%' },
                                { [Op.notILike]: '%junk%' },
                                { [Op.notILike]: '%垃圾%' }
                            ]
                        }
                    }
                });

                if (duplicateInInbox) {
                    console.log(`[Spam Filter] ⏭️ Skipping duplicate (already in ${duplicateInInbox.folder}): ${email.subject?.substring(0, 40)}...`);
                    // 标记为已分析，避免重复处理，但标记为垃圾邮件（因为收件箱已有）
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
                    analyzedCount++;
                    continue;
                }
            }

            console.log(`[Spam Filter] Analyzing: ${email.subject?.substring(0, 50)}...`);

            const analysisResult = await analyzeEmailWithAI(email);

            if (!analysisResult) {
                // 分析失败，跳过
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

                // 仅更新本地数据库，不调用 IMAP 移动
                await email.update({ folder: inboxFolder });
                movedCount++;
                console.log(`[Spam Filter] ✅ Local folder updated to ${inboxFolder}`);
            }

            // 高置信度的垃圾邮件：自动结案（分类=spam，状态=挂起）
            if (!analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                console.log(`[Spam Filter] Auto-closing spam: ${email.subject?.substring(0, 50)}...`);
                await email.update({
                    category: 'spam',
                    handlingStatus: 'on_hold',
                    isReplied: true,
                    status: 'resolved'
                });

                // 同步更新关联的 EmailTicket
                const now = new Date();
                const systemNote = `[系统自动结案] 垃圾邮件 - AI判定置信度${Math.round(analysisResult.confidence * 100)}%`;
                await EmailTicket.update(
                    {
                        category: 'spam',
                        status: 'closed',
                        closedAt: now,
                        notes: sequelize.literal(`COALESCE(notes || E'\\n---\\n', '') || '${systemNote.replace(/'/g, "''")}'`)
                    },
                    { where: { emailId: email.id } }
                );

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

    console.log(`[Spam Filter] ✅ Completed ${account.email}: ${analyzedCount} analyzed, ${movedCount} moved (local only)`);
    return { analyzed: analyzedCount, moved: movedCount };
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
                folder: inboxFolder,
                spamAnalyzed: true,
                spamAnalysisResult: buildUnsubscribeHeuristicResult(),
            };

            // If it was auto-closed as spam, revert to a normal pending item for manual handling.
            if (email.category === 'spam') {
                patch.category = 'unsubscribe';
                patch.handlingStatus = null;
                patch.isReplied = false;
                patch.status = 'pending';
            }

            await email.update(patch);

            await EmailTicket.update(
                { category: 'unsubscribe' },
                { where: { emailId: email.id } }
            );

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

        for (const account of accounts) {
            const result = await processAccountSpam(account);
            totalAnalyzed += result.analyzed;
            totalMoved += result.moved;
        }

        console.log(`[Spam Filter] ✅ All accounts processed: ${totalAnalyzed} analyzed, ${totalMoved} moved`);

    } catch (error) {
        console.error('[Spam Filter] Error:', error.message);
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
            return { analyzed: 0, moved: 0, total: 0 };
        }

        // 计算待分析总数
        const totalPending = await getPendingSpamCount();

        if (totalPending === 0) {
            console.log('[Spam Filter] No unanalyzed spam emails');
            return { analyzed: 0, moved: 0, total: 0 };
        }

        let totalAnalyzed = 0;
        let totalMoved = 0;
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
        }

        console.log(`[Spam Filter] ✅ All accounts processed: ${totalAnalyzed} analyzed, ${totalMoved} moved`);
        return { analyzed: totalAnalyzed, moved: totalMoved, total: totalPending };

    } catch (error) {
        console.error('[Spam Filter] Error:', error.message);
        return { analyzed: 0, moved: 0, total: 0, error: error.message };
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
        return { analyzed: 0, moved: 0 };
    }

    console.log(`[Spam Filter] Found ${spamEmails.length} unanalyzed spam emails`);

    let analyzedCount = 0;
    let movedCount = 0;
    const inboxFolder = getInboxFolder(account);

    for (const email of spamEmails) {
        try {
            // 去重检查
            if (email.messageId) {
                const duplicateInInbox = await Email.findOne({
                    where: {
                        accountId: account.id,
                        messageId: email.messageId,
                        folder: {
                            [Op.and]: [
                                { [Op.notILike]: '%spam%' },
                                { [Op.notILike]: '%junk%' },
                                { [Op.notILike]: '%垃圾%' }
                            ]
                        }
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

            if (!analysisResult) {
                continue;
            }

            analyzedCount++;

            await email.update({
                spamAnalyzed: true,
                spamAnalysisResult: analysisResult
            });

            let wasMoved = false;
            let wasClosed = false;
            if (analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                console.log(`[Spam Filter] Marking as inbox: ${email.subject?.substring(0, 50)}...`);
                await email.update({ folder: inboxFolder });
                movedCount++;
                wasMoved = true;
                console.log(`[Spam Filter] ✅ Local folder updated to ${inboxFolder}`);
            }

            // 高置信度的垃圾邮件：自动结案
            if (!analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
                console.log(`[Spam Filter] Auto-closing spam: ${email.subject?.substring(0, 50)}...`);
                await email.update({
                    category: 'spam',
                    handlingStatus: 'on_hold',
                    isReplied: true,
                    status: 'resolved'
                });

                // 同步更新关联的 EmailTicket
                const now = new Date();
                const systemNote = `[系统自动结案] 垃圾邮件 - AI判定置信度${Math.round(analysisResult.confidence * 100)}%`;
                await EmailTicket.update(
                    {
                        category: 'spam',
                        status: 'closed',
                        closedAt: now,
                        notes: sequelize.literal(`COALESCE(notes || E'\\n---\\n', '') || '${systemNote.replace(/'/g, "''")}'`)
                    },
                    { where: { emailId: email.id } }
                );

                wasClosed = true;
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

    console.log(`[Spam Filter] ✅ Completed ${account.email}: ${analyzedCount} analyzed, ${movedCount} moved`);
    return { analyzed: analyzedCount, moved: movedCount };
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
                await email.update({
                    category: 'spam',
                    handlingStatus: 'on_hold',
                    isReplied: true,
                    status: 'resolved'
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
    _internal: { isUnsubscribeOrStopContactEmail, buildUnsubscribeHeuristicResult, isFailoverError, buildAnalysisPrompt },
};
