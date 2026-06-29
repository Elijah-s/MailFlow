/**
 * Backend-owned thread summary service.
 *
 * The browser requests a summary by seed email id only. This service loads the
 * canonical thread, derives bounded summary input server-side, and caches the
 * structured AI result by a content-addressed key.
 */

const crypto = require('crypto');
const { ThreadSummaryCache } = require('../models');
const { stripHtml, stripQuotedThread, dropVeryLongLines, capText } = require('../utils/translationText');
const { getEmailThread } = require('./emailThreadService');
const { estimateTokens, logTokenUsage } = require('./tokenUsageService');
const workloadScheduler = require('./workloadScheduler');

const SUMMARY_VERSION = 'v2';
const MAX_EMAIL_INPUT_CHARS = 3000;
const MAX_THREAD_INPUT_CHARS = 12000;
const MAX_FIELD_CHARS = 240;
const SUMMARY_MAX_TOKENS = 1024;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const inFlightSummaries = new Map();

function sha256(value) {
    return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function normalizeWhitespace(value) {
    return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function truncate(value, max = MAX_FIELD_CHARS) {
    const text = normalizeWhitespace(value);
    if (text.length <= max) return text;
    return `${text.slice(0, max).trim()}...`;
}

function normalizeSummaryTerminology(value, max = MAX_FIELD_CHARS) {
    return truncate(value, max).replace(/客户/g, '用户');
}

function emailToPlainObject(email) {
    return email?.toJSON ? email.toJSON() : email;
}

function getParticipantLabel(email, field) {
    if (field === 'from') {
        return email.fromName || email.from || '';
    }
    return email.to || email.MailAccount?.email || '';
}

function getVisibleText(email) {
    const rawBody = email.htmlBody || email.body || email.preview || '';
    const text = email.htmlBody ? stripHtml(rawBody) : String(rawBody || '');
    const latest = stripQuotedThread(text);
    const withoutLongLines = dropVeryLongLines(latest, 1200);
    return capText(withoutLongLines, MAX_EMAIL_INPUT_CHARS);
}

function buildThreadItems(emails) {
    return emails
        .map(emailToPlainObject)
        .filter(Boolean)
        .map(email => ({
            id: Number(email.id),
            direction: email.direction || 'incoming',
            receivedAt: email.receivedAt ? new Date(email.receivedAt).toISOString() : null,
            updatedAt: email.updatedAt ? new Date(email.updatedAt).toISOString() : null,
            from: getParticipantLabel(email, 'from'),
            to: getParticipantLabel(email, 'to'),
            subject: email.subject || '',
            text: getVisibleText(email),
        }));
}

function buildThreadHash(items) {
    const stable = items.map(item => ({
        id: item.id,
        direction: item.direction,
        receivedAt: item.receivedAt,
        subject: item.subject,
        textHash: sha256(item.text),
    }));
    return sha256(JSON.stringify(stable));
}

function buildThreadSummaryCacheKey(threadHash) {
    return `thread-summary:${SUMMARY_VERSION}:${threadHash}`;
}

function buildPromptInput(items) {
    let remaining = MAX_THREAD_INPUT_CHARS;
    const bounded = [];

    for (const item of items) {
        const header = [
            `邮件ID: ${item.id}`,
            `方向: ${item.direction === 'outgoing' ? '客服回复' : '用户来信'}`,
            `时间: ${item.receivedAt || ''}`,
            `发件人: ${item.from}`,
            `收件人: ${item.to}`,
            `主题: ${item.subject}`,
            '正文:',
        ].join('\n');
        const budget = Math.max(0, remaining - header.length - 16);
        if (budget <= 0) break;
        const body = item.text.length > budget ? `${item.text.slice(0, budget).trim()}\n[单封内容已截断]` : item.text;
        const block = `${header}\n${body}`;
        bounded.push(block);
        remaining -= block.length;
    }

    return bounded.join('\n\n---\n\n');
}

function parseJsonObject(content) {
    const text = String(content || '').trim();
    if (!text) throw new Error('AI summary response is empty');

    const withoutFence = text
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    try {
        return JSON.parse(withoutFence);
    } catch {
        const start = withoutFence.indexOf('{');
        const end = withoutFence.lastIndexOf('}');
        if (start >= 0 && end > start) {
            return JSON.parse(withoutFence.slice(start, end + 1));
        }
        throw new Error('AI summary response is not valid JSON');
    }
}

function normalizeStringArray(value) {
    if (!Array.isArray(value)) return [];
    return value.map(item => normalizeSummaryTerminology(item, 160)).filter(Boolean).slice(0, 8);
}

function normalizeSummaryPayload(value, items) {
    const parsed = typeof value === 'string' ? parseJsonObject(value) : value;
    const overviewZh = normalizeSummaryTerminology(parsed?.overviewZh || parsed?.overview || parsed?.summaryZh || '', 420);
    if (!overviewZh) {
        throw new Error('AI summary response missing overviewZh');
    }

    const rawEmailSummaries = parsed?.emailSummariesById || parsed?.emailSummaries || {};
    const emailSummaries = {};
    for (const item of items) {
        const raw = rawEmailSummaries[item.id] || rawEmailSummaries[String(item.id)] || '';
        if (raw) {
            emailSummaries[item.id] = normalizeSummaryTerminology(raw, 220);
        }
    }

    return {
        version: SUMMARY_VERSION,
        overviewZh,
        keyFacts: normalizeStringArray(parsed?.keyFacts),
        previousActions: normalizeStringArray(parsed?.previousActions),
        pendingItems: normalizeStringArray(parsed?.pendingItems),
        emailSummaries,
    };
}

function getProviderConfig() {
    const { getAiConfig, buildChatCompletionsEndpoint } = require('../routes/ai');
    const config = getAiConfig();
    const summaryCfg = config.featureAssignment?.threadSummary;
    const translationCfg = config.featureAssignment?.translation;
    const featureCfg = (summaryCfg?.providerId && summaryCfg) ||
        (translationCfg?.providerId && { ...translationCfg, _fallback: true }) ||
        null;
    if (!featureCfg) {
        throw new Error('未配置线程摘要服务商');
    }

    const provider = config.providers?.find(p => p.id === featureCfg.providerId);
    if (!provider) {
        throw new Error('线程摘要服务商不存在');
    }
    if (!provider.apiKey) {
        throw new Error('线程摘要服务商 API Key 未配置');
    }

    return {
        aiConfig: config,
        provider,
        model: featureCfg.model || provider.models?.[0],
        endpointFor: selectedProvider => buildChatCompletionsEndpoint(selectedProvider.baseUrl),
        featureCfg,
    };
}

async function callSummaryModel(items, seedEmailId, options = {}) {
    const cfg = getProviderConfig();
    const threadText = buildPromptInput(items);
    const systemPrompt = [
        '你是客服邮件系统的会话摘要助手。请只根据输入邮件事实输出中文 JSON。',
        '目标是帮助客服快速了解多封往来邮件的历史情况。',
        '用词要求：涉及来信方统一称为“用户”，不要使用“客户”，避免与“客服”混淆。',
        '输出必须精简：overviewZh 不超过 180 个中文字符；keyFacts、previousActions、pendingItems 各最多 4 条；单封邮件摘要不超过 60 个中文字符。',
        '必须输出 JSON 对象，字段为：',
        '{',
        '  "overviewZh": "3-5 句总体历史摘要",',
        '  "keyFacts": ["关键事实，含账号/订单/金额/产品/时间等"],',
        '  "previousActions": ["客服已回复或已处理动作"],',
        '  "pendingItems": ["当前还需要客服核实或继续处理的事项"],',
        '  "emailSummariesById": {"邮件ID": "该封邮件一句话摘要"}',
        '}',
        '不要输出 Markdown，不要编造未在邮件中出现的信息。',
    ].join('\n');

    const feature = options.workloadFeature || 'thread_summary_manual';
    const candidates = workloadScheduler.resolveConfiguredFeatureCandidates(cfg.aiConfig, 'threadSummary', {
        fallbackFeatureKeys: ['translation'],
    });

    return workloadScheduler.runFeature(feature, {
        candidates,
        run: async ({ provider, model }) => {
            const requestBody = {
                model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: `往来邮件如下：\n\n${threadText}` },
                ],
                temperature: 0,
                max_tokens: SUMMARY_MAX_TOKENS,
            };

            const { fetchWithTimeout } = require('../routes/ai');
            const response = await fetchWithTimeout(cfg.endpointFor(provider), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${provider.apiKey}`,
                },
                body: JSON.stringify(requestBody),
            }, 45_000);

            if (!response.ok) {
                const errText = await response.text().catch(() => '');
                throw new Error(`AI summary call failed for email ${seedEmailId}: ${response.status} ${errText.slice(0, 200)}`);
            }

            const data = await response.json();
            const content = data?.choices?.[0]?.message?.content?.trim();
            if (!content) {
                throw new Error(`AI summary returned empty content for email ${seedEmailId}`);
            }

            const usage = data.usage;
            const promptTokens = usage?.prompt_tokens || estimateTokens(systemPrompt + threadText);
            const completionTokens = usage?.completion_tokens || estimateTokens(content);
            logTokenUsage({
                feature: 'thread_summary',
                providerId: provider.id || provider.name,
                model,
                promptTokens,
                completionTokens,
                emailId: Number(seedEmailId) || null,
            }).catch(() => {});

            return {
                providerId: provider.id || provider.name || null,
                model: model || null,
                payload: normalizeSummaryPayload(content, items),
            };
        },
    });
}

function parseCachedSummary(cache, items) {
    const expired = cache.expiresAt && new Date(cache.expiresAt).getTime() <= Date.now();
    if (expired) return null;
    return normalizeSummaryPayload(JSON.parse(cache.summaryJson), items);
}

async function getThreadSummary(emailId, options = {}) {
    const loadThread = options.threadLoader || getEmailThread;
    const thread = await loadThread(emailId);
    if (!thread) return null;

    const items = buildThreadItems(thread.emails);
    const threadHash = buildThreadHash(items);
    const cacheKey = buildThreadSummaryCacheKey(threadHash);
    const cacheModel = options.cacheModel || ThreadSummaryCache;
    const generate = options.generateSummary || callSummaryModel;

    const existingGeneration = !options.force ? inFlightSummaries.get(cacheKey) : null;
    if (existingGeneration) {
        const result = await existingGeneration;
        return { ...result, cached: true };
    }

    if (!options.force) {
        const cached = await cacheModel.findOne({ where: { cacheKey } });
        if (cached) {
            const payload = parseCachedSummary(cached, items);
            if (payload) {
                return {
                    emailId: thread.seed.id,
                    count: items.length,
                    threadHash,
                    cacheKey,
                    cached: true,
                    ...payload,
                };
            }
        }
    }

    const generationAfterCacheMiss = !options.force ? inFlightSummaries.get(cacheKey) : null;
    if (generationAfterCacheMiss) {
        const result = await generationAfterCacheMiss;
        return { ...result, cached: true };
    }

    const generation = (async () => {
        const generated = await generate(items, thread.seed.id, {
            workloadFeature: options.workloadFeature || 'thread_summary_manual',
        });
        const payload = normalizeSummaryPayload(generated.payload, items);
        const expiresAt = new Date(Date.now() + CACHE_TTL_MS);

        await cacheModel.upsert({
            cacheKey,
            seedEmailId: Number(thread.seed.id),
            threadHash,
            summaryVersion: SUMMARY_VERSION,
            providerId: generated.providerId || null,
            model: generated.model || null,
            summaryJson: JSON.stringify(payload),
            expiresAt,
        });

        return {
            emailId: thread.seed.id,
            count: items.length,
            threadHash,
            cacheKey,
            cached: false,
            ...payload,
        };
    })();

    if (!options.force) {
        inFlightSummaries.set(cacheKey, generation);
    }

    try {
        return await generation;
    } finally {
        if (!options.force && inFlightSummaries.get(cacheKey) === generation) {
            inFlightSummaries.delete(cacheKey);
        }
    }
}

module.exports = {
    SUMMARY_VERSION,
    getThreadSummary,
    buildThreadItems,
    buildThreadHash,
    buildThreadSummaryCacheKey,
    normalizeSummaryPayload,
    parseJsonObject,
    _internal: {
        getVisibleText,
        buildPromptInput,
        callSummaryModel,
        getProviderConfig,
        parseCachedSummary,
        inFlightSummaries,
    },
};
