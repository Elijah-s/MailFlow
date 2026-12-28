const express = require('express');
const router = express.Router();
const { Email, EmailCategory, sequelize } = require('../../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../../middleware/permissions');
const { reportLimiter } = require('../../middleware/rateLimit');
const {
    loadAiConfigForAnalytics,
} = require('../../services/analyticsPromptConfig');
const {
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    assertAnalyticsAccountAccess,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
const workloadScheduler = require('../../services/workloadScheduler');
const { buildIncomingInboxEmailWhere } = require('../../utils/inScope');
const { assertSafeHttpUrl, getSafeAllowLoopback } = require('../../utils/ssrfGuard');
const {
    buildReportSnapshot,
    buildSnapshotMeta,
} = require('../../utils/analyticsSnapshot');
const {
    ANALYSIS_REPORT_SECTION_TITLES,
    HIDDEN_SYSTEM_CATEGORIES,
    buildAnalysisReportTitle,
    buildCategoryDedupeMap,
    buildOverallDedupeStats,
    buildPeriodContext,
    calcChangeRate,
    formatDate,
    getAccountLabel,
    getLiveReportBaseline,
    loadOperationalAnalyticsAccount,
    mergeCategoryDedupeStats,
    normalizeSender,
    sendBusyJson,
    validAnalysis,
} = require('./shared');
const {
    getDefaultAnalysisPrompt,
} = require('./prompts');

const ANALYSIS_MAX_TOKENS = 8192;
// Applies to custom prompts too: the owner found reports too jargon-heavy (2026-10-14).
const ANALYSIS_SYSTEM_PROMPT = `你是客服团队里负责看数据的同事，根据公司一款面向全球海外用户的 AI 创作产品（具体是哪个产品见下面的说明）在统计周期内的用户来信，写一份给老板和客服同事看的周报。

这份报告的依据只有客服收到的邮件和分类统计。你能确定的只是：用户反映了什么、有多少封邮件和多少位用户、集中在哪些问题上。无论后面的提示词怎么写，都要遵守以下要求：

报告标题和第 1 节“数据总览”由系统生成，不要输出。
页面上已有按问题类型逐类列出封数、人数的统计表，报告里不要再画逐类数量对比表；需要时只引用个别数字。

【边界】
- 不替产品、运营设计具体方案（例如改界面、改流程、做新功能）。对产品和运营只写“用户集中反映了什么、涉及多少封或多少位用户、典型说法是什么”，最多加一句“建议产品评估……”。
- 不写任何政策、时效、价格、权益、退款或补偿承诺，例如“X 个工作日到账”“享有终身商用权”“可以退款”。这些内容以客服处理手册和知识库为准；需要提到时写“按手册中的标准口径回复”。
- 只根据给出的数据和邮件内容写；看不出原因时直接写“从邮件里看不出原因”，不要猜。

【写法】
- 平实、客观的书面中文。每个结论先讲清楚：发生了什么、涉及多少封邮件或多少位用户。
- 不用术语和英文缩写，例如“根因”“痛点”“漏斗”“转化”“闭环”“抓手”“赋能”“维度”“颗粒度”“心智”；也不用夸张或情绪化的说法，例如“火情”“疯狂”“炸了”“暴增”“扑灭”。产品里的专有名词（如 Credits、Persona）第一次出现时用半句话解释。
- 数字要具体，例如“退款类 182 封，比上周多 22 封（约 14%）”，不要只写“显著上升”。
- 句子要短，每段不超过 3 句，多用列表；表格只在对比数字时使用。
- 客服侧建议只写客服能做的事：处理优先级、流程上的注意点、哪些问题需要补充到知识库或手册、哪些问题需要找产品或运营确认。`;
const TRUNCATED_NOTE = '\n\n> 报告达到长度上限，后面的内容没有生成完。可以点「重新生成」，或在提示词里要求写得更精简。';

async function generateAnalysisAiResponse({
    candidates,
    aiPrompt,
    accountLabel,
    periodLabel,
    currentTotal,
    previousTotal,
    changeRateStr,
    categoryList,
    overviewMarkdown,
    reportSnapshot,
    snapshotMeta,
    runFeature = workloadScheduler.runFeature,
    fetchImpl = fetch,
    resolveBaseUrlImpl = baseUrl => {
        if (!baseUrl) return baseUrl;
        if (process.env.NODE_ENV !== 'production') {
            return baseUrl.replace(/host\.docker\.internal/g, 'localhost');
        }
        return baseUrl;
    },
}) {
    const AI_TIMEOUT_MS = 300000;
    const MAX_RETRIES = 2;

    try {
        const generated = await runFeature('analytics_report', {
            candidates,
            run: async ({ provider, model, usedFallback, queueWaitMs }) => {
                const baseUrl = resolveBaseUrlImpl(provider.baseUrl);
                const endpoint = baseUrl.includes('/chat/completions') ? baseUrl :
                    (baseUrl.includes('/v1') ? `${baseUrl.replace(/\/$/, '')}/chat/completions` : `${baseUrl.replace(/\/$/, '')}/v1/chat/completions`);

                if (fetchImpl === fetch) {
                    await assertSafeHttpUrl(endpoint, { allowLoopback: getSafeAllowLoopback() });
                }

                let lastError = null;
                let analysisText = '';

                for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
                    let finish, usage;
                    analysisText = '';
                    try {
                        if (attempt > 0) {
                            console.log(`[Analytics] Retrying AI request (attempt ${attempt + 1}/${MAX_RETRIES + 1})...`);
                        }

                        const controller = new AbortController();
                        const timeoutId = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
                        let response;
                        try {
                            if (fetchImpl === fetch) finish = require('../../services/tokenUsageService').startUsage({
                                feature: 'analytics_report', stage: 'report', providerId: provider.id || provider.name,
                                model: model || provider.models?.[0] || 'gpt-3.5-turbo', usedFallback, queueWaitMs });
                            response = await fetchImpl(endpoint, {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'Authorization': `Bearer ${provider.apiKey}`
                                },
                                redirect: 'error',
                                body: JSON.stringify({
                                    model: model || provider.models?.[0] || 'gpt-3.5-turbo',
                                    messages: [
                                        { role: 'system', content: ANALYSIS_SYSTEM_PROMPT },
                                        { role: 'user', content: aiPrompt }
                                    ],
                                    // Weekly reports with tables run past 3,000 Chinese characters; 2000 tokens cut them mid-sentence.
                                    max_tokens: ANALYSIS_MAX_TOKENS,
                                    temperature: 0.7,
                                    stream: true
                                }),
                                signal: controller.signal
                            });
                        } finally {
                            clearTimeout(timeoutId);
                        }

                        if (!response.ok) {
                            finish?.();
                            await response.text();
                            console.error(`[Analytics] AI API error status=${response.status}`);
                            lastError = new Error(`AI API error: ${response.status}`);
                            continue;
                        }

                        analysisText = '';
                        let finishReason = null;
                        let responseModel = model;
                        const reader = response.body;
                        const decoder = new TextDecoder();
                        let buffer = '';

                        for await (const chunk of reader) {
                            buffer += decoder.decode(chunk, { stream: true });
                            const lines = buffer.split('\n');
                            buffer = lines.pop() || '';

                            for (const line of lines) {
                                const trimmed = line.trim();
                                if (!trimmed || !trimmed.startsWith('data: ')) continue;
                                const data = trimmed.slice(6);
                                if (data === '[DONE]') break;

                                try {
                                    const parsed = JSON.parse(data);
                                    if (parsed.usage) usage = parsed.usage;
                                    const content = parsed.choices?.[0]?.delta?.content || '';
                                    if (typeof content === 'string') analysisText += content;
                                    if (parsed.choices?.[0]?.finish_reason) finishReason = parsed.choices[0].finish_reason;
                                    if (parsed.model && !responseModel) responseModel = parsed.model;
                                } catch {
                                    // Skip malformed SSE payloads
                                }
                            }
                        }

                        finish?.(usage, ANALYSIS_SYSTEM_PROMPT + aiPrompt, analysisText);
                        if (validAnalysis(analysisBody(analysisText))) {
                            if (finishReason === 'length') {
                                console.warn(`[Analytics] Report hit the ${ANALYSIS_MAX_TOKENS}-token limit and was cut off (model ${responseModel || model})`);
                                analysisText += TRUNCATED_NOTE;
                            }
                            console.log(`[Analytics] ✅ 流式生成报告成功，模型: ${responseModel}，长度: ${analysisText.length} 字符，结束原因: ${finishReason || 'unknown'}`);
                            return {
                                analysis: analysisText,
                                model: responseModel || model,
                            };
                        }

                        lastError = new Error('AI 返回内容为空');
                    } catch (err) {
                        finish?.();
                        lastError = err;
                        console.error(`[Analytics] AI request error (attempt ${attempt + 1}):`, err.message);
                        if (attempt < MAX_RETRIES) {
                            await new Promise(resolve => setTimeout(resolve, 1000));
                        }
                    }
                }

                throw lastError || new Error('AI 服务暂时不可用');
            },
        });

        if (!validAnalysis(analysisBody(generated?.analysis))) throw new Error('AI 返回内容为空或无效');
        return {
            analysis: overviewMarkdown
                ? composeAnalysisReport(accountLabel, overviewMarkdown, generated.analysis)
                : generated.analysis,
            aiGenerated: true,
            model: generated.model,
            generatedAt: new Date().toISOString(),
            reportSnapshot,
            snapshotMeta,
        };
    } catch (err) {
        if (workloadScheduler.isBusyError(err)) {
            throw err;
        }

        console.error('[Analytics] All AI retries failed:', err?.message);
        return {
            analysis: generatePlaceholderAnalysis(accountLabel, periodLabel, currentTotal, previousTotal, changeRateStr, categoryList, overviewMarkdown),
            aiGenerated: false,
            reportSnapshot,
            snapshotMeta,
            error: `AI 服务暂时不可用：${err?.message || '请稍后重试'}`,
        };
    }
}

function selectAnalysisPromptTemplate(aiConfig, accountId, account) {
    return aiConfig?.customPrompts?.[accountId] || getDefaultAnalysisPrompt(account);
}

function buildOverviewSection({
    periodLabel,
    comparePeriodLabel,
    currentTotal,
    previousTotal,
    changeRateStr,
    overallDedupe,
}) {
    const lines = [
        `## ${ANALYSIS_REPORT_SECTION_TITLES[0]}`,
        '',
        `- 统计周期：${periodLabel}（对比 ${comparePeriodLabel}）`,
        `- 来信：本期 ${currentTotal} 封，上期 ${previousTotal} 封，变化 ${changeRateStr}`,
    ];

    if (overallDedupe) {
        const current = overallDedupe.current || {};
        const previous = overallDedupe.previous || {};
        const uniqueSenders = current.uniqueSenders || 0;
        const previousUniqueSenders = previous.uniqueSenders || 0;
        const repeatSenderCount = current.repeatSenderCount || 0;
        const extraRepeatEmails = current.extraRepeatEmails || 0;
        const pct = currentTotal > 0
            ? ((extraRepeatEmails / currentTotal) * 100).toFixed(1)
            : '0.0';

        lines.push(
            `- 来信用户（按发件人去重）：本期 ${uniqueSenders} 人，上期 ${previousUniqueSenders} 人，变化 ${calcChangeRate(uniqueSenders, previousUniqueSenders)}`,
            `- 重复来信：本期 ${repeatSenderCount} 位用户来信不止一封，多出 ${extraRepeatEmails} 封（占本期来信 ${pct}%）`,
        );
    }

    return lines.join('\n');
}

const OVERVIEW_HEADING_PATTERN = /^(#{1,3})[ \t]*\*{0,2}[ \t]*1[.、]?[ \t]*\*{0,2}[ \t]*数据总览[ \t]*\*{0,2}[ \t]*\r?$/m;

function replaceOverviewSection(text, overviewMarkdown) {
    if (typeof text !== 'string') return text;

    const headingMatch = OVERVIEW_HEADING_PATTERN.exec(text);
    if (!headingMatch) return text;

    const sectionStart = headingMatch.index;
    const headingEnd = sectionStart + headingMatch[0].length;
    const rest = text.slice(headingEnd);
    const nextHeadingMatch = /^#{1,6}[ \t]+\S/m.exec(rest);
    const sectionEnd = nextHeadingMatch ? headingEnd + nextHeadingMatch.index : text.length;
    const sectionText = text.slice(sectionStart, sectionEnd);
    const trailingWhitespace = sectionText.match(/\s*$/)?.[0] || '';

    return text.slice(0, sectionStart) + overviewMarkdown + trailingWhitespace + text.slice(sectionEnd);
}

function analysisBody(aiText) {
    if (typeof aiText !== 'string') return '';
    let rest = aiText;
    const firstH2 = /^##[ \t]+\S/m.exec(rest);
    if (firstH2) {
        rest = rest.slice(firstH2.index);
    }

    return replaceOverviewSection(rest, '').trim();
}

function composeAnalysisReport(accountLabel, overviewMarkdown, aiText) {
    return buildAnalysisReportTitle(accountLabel) + '\n\n' + overviewMarkdown + '\n\n' + analysisBody(aiText);
}

/**
 * POST /api/analytics/generate-analysis
 * Generate AI analysis report for the specified date range
 */
router.post('/generate-analysis', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), reportLimiter, async (req, res) => {
    try {
        const { weekStart: weekStartParam, weekEnd: weekEndParam, accountId, model: requestedModel, providerId: requestedProviderId } = req.body;

        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const periodContext = buildPeriodContext({
            weekStart: weekStartParam,
            weekEnd: weekEndParam,
        });
        const currentWeekStart = periodContext.current.start;
        const currentWeekEnd = periodContext.current.end;
        const previousWeekStart = periodContext.compare.start;
        const previousWeekEnd = periodContext.compare.end;

        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });
        const accountIdNum = Number(account.id);
        const accountLabel = account ? getAccountLabel(account.email) : 'Unknown';

        // Get totals (all incoming INBOX emails, unified with 数据总览)
        const currentTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
            })
        });

        const previousTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: periodContext.compare.endExclusive }
            })
        });

        const liveBaseline = await getLiveReportBaseline({
            accountId: accountIdNum,
            currentPeriod: periodContext.current,
            comparePeriod: periodContext.compare,
        });

        // Get category stats
        const categories = await EmailCategory.findAll({ raw: true });
        const categoryMap = {};
        categories.forEach(c => { categoryMap[c.name] = c; });

        const currentCategoryStats = await Email.findAll({
            attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
            }),
            group: ['category'],
            raw: true
        });

        const previousCategoryStats = await Email.findAll({
            attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: periodContext.compare.endExclusive }
            }),
            group: ['category'],
            raw: true
        });

        const [currentCategorySenderRows, previousCategorySenderRows] = await Promise.all([
            Email.findAll({
                attributes: ['category', 'from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
                }),
                raw: true
            }),
            Email.findAll({
                attributes: ['category', 'from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: periodContext.compare.endExclusive }
                }),
                raw: true
            })
        ]);

        const currentCategoryMap = {};
        currentCategoryStats.forEach(s => { currentCategoryMap[s.category || 'uncategorized'] = parseInt(s.count) || 0; });
        const previousCategoryMap = {};
        previousCategoryStats.forEach(s => { previousCategoryMap[s.category || 'uncategorized'] = parseInt(s.count) || 0; });
        const currentCategoryDedupeMap = buildCategoryDedupeMap(currentCategorySenderRows);
        const previousCategoryDedupeMap = buildCategoryDedupeMap(previousCategorySenderRows);

        // Build category summary for AI prompt
        const categoryList = Object.keys({ ...currentCategoryMap, ...previousCategoryMap })
            .filter(cat => !HIDDEN_SYSTEM_CATEGORIES.includes(cat))
            .map(cat => {
                const curr = currentCategoryMap[cat] || 0;
                const prev = previousCategoryMap[cat] || 0;
                const meta = categoryMap[cat];
                const displayName = meta?.displayName || cat;
                const change = prev > 0 ? ((curr - prev) / prev * 100).toFixed(1) : (curr > 0 ? '+100' : '0');
                const arrow = curr > prev ? '↑' : (curr < prev ? '↓' : '→');
                return {
                    category: cat,
                    displayName,
                    current: curr,
                    previous: prev,
                    change,
                    arrow,
                    dedupeStats: mergeCategoryDedupeStats(
                        currentCategoryDedupeMap[cat],
                        previousCategoryDedupeMap[cat],
                    ),
                };
            })
            .sort((a, b) => b.current - a.current);

        // Helper: Extract region from email domain
        function extractRegionFromEmail(email) {
            const domain = (email || '').split('@')[1]?.toLowerCase() || '';
            if (domain.endsWith('.jp')) return '日本';
            if (domain.endsWith('.kr')) return '韩国';
            if (domain.endsWith('.de')) return '德国';
            if (domain.endsWith('.fr')) return '法国';
            if (domain.endsWith('.es')) return '西班牙';
            if (domain.endsWith('.it')) return '意大利';
            if (domain.endsWith('.br')) return '巴西';
            if (domain.endsWith('.ru')) return '俄罗斯';
            if (domain.endsWith('.cn') || domain.endsWith('.com.cn')) return '中国';
            if (domain.endsWith('.tw')) return '台湾';
            if (domain.endsWith('.hk')) return '香港';
            if (domain.endsWith('.sg')) return '新加坡';
            if (domain.endsWith('.in')) return '印度';
            if (domain.endsWith('.au')) return '澳大利亚';
            if (domain.endsWith('.uk') || domain.endsWith('.co.uk')) return '英国';
            if (domain.endsWith('.ca')) return '加拿大';
            if (domain.endsWith('.mx')) return '墨西哥';
            if (domain.endsWith('.nl')) return '荷兰';
            if (domain.endsWith('.se')) return '瑞典';
            if (domain.endsWith('.pl')) return '波兰';
            if (domain.endsWith('.th')) return '泰国';
            if (domain.endsWith('.vn')) return '越南';
            if (domain.endsWith('.id')) return '印尼';
            if (domain.endsWith('.ph')) return '菲律宾';
            if (domain.endsWith('.my')) return '马来西亚';
            return null; // 通用域名不计入地区统计
        }

        // Helper: Clean HTML from body text
        function cleanBodyText(body) {
            if (!body) return '';
            return body
                .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
                .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
                .replace(/<[^>]+>/g, ' ')
                .replace(/&nbsp;/g, ' ')
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/\s+/g, ' ')
                .trim();
        }

        // Get email samples for ALL categories with content (lowered threshold to 3)
        const ANALYSIS_THRESHOLD = 3;
        const categoriesNeedingAnalysis = categoryList.filter(c => c.current >= ANALYSIS_THRESHOLD);
        const emailSamplesMap = {};
        const regionStats = {};

        for (const cat of categoriesNeedingAnalysis) {
            // Get all emails for this category (up to 100) with body content
            const samples = await Email.findAll({
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: cat.category,
                    receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
                }),
                attributes: ['id', 'subject', 'from', 'body', 'htmlBody'],
                limit: 100,
                order: [['receivedAt', 'DESC']],
                raw: true
            });

            emailSamplesMap[cat.category] = samples.map(e => {
                // Track region statistics
                const region = extractRegionFromEmail(e.from);
                if (region) {
                    regionStats[region] = (regionStats[region] || 0) + 1;
                }

                return {
                    subject: e.subject?.substring(0, 150) || '(无主题)',
                    from: normalizeSender(e.from),
                    region: region,
                    // Include body excerpt for first 20 emails per category
                    bodyExcerpt: cleanBodyText(e.body || e.htmlBody).substring(0, 400)
                };
            });
        }

        // Build AI prompt with comprehensive data
        const changeRateStr = calcChangeRate(currentTotal, previousTotal);
        const periodLabel = periodContext.current.label;
        const overallDedupe = {
            current: buildOverallDedupeStats(currentCategorySenderRows),
            previous: buildOverallDedupeStats(previousCategorySenderRows),
        };
        const overviewMarkdown = buildOverviewSection({
            periodLabel,
            comparePeriodLabel: periodContext.compare.label,
            currentTotal,
            previousTotal,
            changeRateStr,
            overallDedupe,
        });
        const reportSnapshot = buildReportSnapshot({
            currentTotal,
            previousTotal,
            changeRate: changeRateStr,
            periodLabel,
            accountLabel,
            categoryStats: categoryList.map(c => ({
                category: c.category,
                displayName: c.displayName,
                current: c.current,
                previous: c.previous,
                changeRate: `${c.arrow}${c.change}%`,
                dedupeStats: c.dedupeStats,
            })),
            overallDedupe,
        });
        const snapshotMeta = buildSnapshotMeta({
            generatedAt: new Date(),
            currentPeriod: {
                start: formatDate(currentWeekStart),
                end: formatDate(currentWeekEnd),
            },
            comparePeriod: {
                start: formatDate(previousWeekStart),
                end: formatDate(previousWeekEnd),
            },
            filters: {
                direction: 'incoming',
                folders: ['INBOX', '收件箱'],
                excludedCategories: [],
            },
            currentTotal,
            previousTotal,
            currentMaxUpdatedAt: liveBaseline.currentMaxUpdatedAt,
            previousMaxUpdatedAt: liveBaseline.previousMaxUpdatedAt,
            changeRate: changeRateStr,
        });

        const categoryStatsSummary = categoryList.map(c =>
            `- ${c.displayName}: ${c.current}封 (${c.arrow}${c.change}%)；按发件人去重 ${c.dedupeStats.currentUniqueSenders} 人（上周 ${c.dedupeStats.previousUniqueSenders} 人）；重复来信 ${c.dedupeStats.currentRepeatSenderCount} 人，额外重复邮件 ${c.dedupeStats.currentExtraRepeatEmails} 封`
        ).join('\n');

        // Build detailed email content samples
        let emailContentText = '';
        for (const cat of categoriesNeedingAnalysis) {
            const samples = emailSamplesMap[cat.category] || [];
            emailContentText += `\n\n【${cat.displayName}】(${cat.current}封)\n`;
            emailContentText += `去重统计：${cat.dedupeStats.currentUniqueSenders} 个用户，重复来信 ${cat.dedupeStats.currentRepeatSenderCount} 人，额外重复邮件 ${cat.dedupeStats.currentExtraRepeatEmails} 封。\n`;
            if (cat.dedupeStats.currentTopRepeatSenders.length > 0) {
                emailContentText += `重复来信用户样例：${cat.dedupeStats.currentTopRepeatSenders.map(item => `${item.sender}(${item.count}封)`).join('、')}\n`;
            }

            // For each sample, include subject and body excerpt
            samples.slice(0, 30).forEach((e, i) => {
                const regionTag = e.region ? `[${e.region}]` : '';
                emailContentText += `\n${i + 1}. ${regionTag} ${e.subject}`;
                if (e.bodyExcerpt && e.bodyExcerpt.length > 20) {
                    emailContentText += `\n   内容摘要: ${e.bodyExcerpt.substring(0, 300)}${e.bodyExcerpt.length > 300 ? '...' : ''}`;
                }
            });
        }

        // Load custom prompt if exists, otherwise use default
        const aiConfig = loadAiConfigForAnalytics();

        // 获取自定义或默认提示词模板
        const promptTemplate = selectAnalysisPromptTemplate(aiConfig, accountId, account);

        // 替换模板变量
        const aiPrompt = promptTemplate
            .replace(/\$\{accountLabel\}/g, accountLabel)
            .replace(/\$\{periodLabel\}/g, periodLabel)
            .replace(/\$\{currentTotal\}/g, String(currentTotal))
            .replace(/\$\{previousTotal\}/g, String(previousTotal))
            .replace(/\$\{changeRateStr\}/g, changeRateStr)
            .replace(/\$\{categoryStatsSummary\}/g, categoryStatsSummary)
            .replace(/\$\{emailContentText\}/g, emailContentText || '(无邮件样本)');


        let candidates;
        try {
            candidates = workloadScheduler.resolveAnalyticsCandidates(aiConfig, {
                requestedProviderId,
                requestedModel,
            });
        } catch (selectionError) {
            const statusCode = Number(selectionError.statusCode) || 400;
            return res.status(statusCode).json({
                error: selectionError.message || '分析模型选择无效',
                code: selectionError.code || 'AI_PROVIDER_NOT_ALLOWED',
            });
        }

        if (!candidates.length) {
            // Return a placeholder analysis if no AI is configured
            return res.json({
                analysis: generatePlaceholderAnalysis(accountLabel, periodLabel, currentTotal, previousTotal, changeRateStr, categoryList, overviewMarkdown),
                aiGenerated: false,
                reportSnapshot,
                snapshotMeta,
            });
        }

        // 使用流式（streaming）调用 AI API，避免代理层 Nginx 网关超时（504）
        // 流式请求下有持续数据流回，不会触发 proxy_read_timeout
        try {
            const payload = await generateAnalysisAiResponse({
                candidates,
                aiPrompt,
                accountLabel,
                periodLabel,
                currentTotal,
                previousTotal,
                changeRateStr,
                categoryList,
                overviewMarkdown,
                reportSnapshot,
                snapshotMeta,
            });
            return res.json(payload);
        } catch (err) {
            if (workloadScheduler.isBusyError(err)) {
                return sendBusyJson(res, err);
            }
            throw err;
        }

    } catch (error) {
        if (workloadScheduler.isBusyError(error)) {
            return sendBusyJson(res, error);
        }
        console.error('[Analytics] Generate analysis error:', error);
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '生成分析报告失败' });
    }
});

/**
 * Generate placeholder analysis when AI is not available
 */
function generatePlaceholderAnalysis(accountLabel, periodLabel, currentTotal, previousTotal, changeRateStr, categoryList, overviewMarkdown) {
    const trend = currentTotal > previousTotal ? '上升' : (currentTotal < previousTotal ? '下降' : '持平');
    const increased = categoryList.filter(c => c.current > c.previous).slice(0, 5);
    const decreased = categoryList.filter(c => c.current < c.previous).slice(0, 5);

    let report = `${buildAnalysisReportTitle(accountLabel)}\n\n`;
    if (overviewMarkdown) {
        report += `${overviewMarkdown}\n\n`;
    } else {
        report += `## ${ANALYSIS_REPORT_SECTION_TITLES[0]}\n\n`;
        report += `- 统计周期：${periodLabel}\n`;
        report += `- 本期邮件总量：${currentTotal} 封\n`;
        report += `- 对比期邮件总量：${previousTotal} 封\n`;
        report += `- 环比变化：${changeRateStr}，整体${trend}\n\n`;
    }

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[1]}\n\n`;
    if (increased.length === 0 && decreased.length === 0) {
        report += `- 暂无明显上升或下降的问题类型。\n\n`;
    }

    if (increased.length > 0) {
        report += `**上升的问题类型:**\n`;
        increased.forEach(c => {
            report += `- ${c.displayName}: ${c.current}封 (${c.arrow}${c.change}%)\n`;
        });
        report += `\n`;
    }

    if (decreased.length > 0) {
        report += `**下降的问题类型:**\n`;
        decreased.forEach(c => {
            report += `- ${c.displayName}: ${c.current}封 (${c.arrow}${c.change}%)\n`;
        });
        report += `\n`;
    }

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[2]}\n\n`;
    if (categoryList.length > 0) {
        categoryList.slice(0, 8).forEach(c => {
            report += `- ${c.displayName}: ${c.current} 封（${c.arrow}${c.change}%）\n`;
        });
    } else {
        report += `- 暂无可分析的问题类型数据。\n`;
    }
    report += `\n`;

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[3]}\n\n`;
    report += `- 当前为基础统计版本，未调用 AI 深度分析，暂不输出需要产品/运营关注的问题。\n\n`;

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[4]}\n\n`;
    report += `- 建议配置可用 AI 分析服务后重新生成，以获得问题根因、风险判断和客服话术建议。\n`;

    return report;
}

module.exports = router;
module.exports.buildOverviewSection = buildOverviewSection;
module.exports.composeAnalysisReport = composeAnalysisReport;
module.exports.replaceOverviewSection = replaceOverviewSection;
module.exports.generateAnalysisAiResponse = generateAnalysisAiResponse;
module.exports.generatePlaceholderAnalysis = generatePlaceholderAnalysis;
module.exports.selectAnalysisPromptTemplate = selectAnalysisPromptTemplate;
