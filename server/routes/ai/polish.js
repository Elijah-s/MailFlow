const express = require('express');
const router = express.Router();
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
    assertSafeHttpUrl,
    getSafeAllowLoopback,
} = require('../../utils/ssrfGuard');
const {
    classifyError,
} = require('../../utils/errorKind');
const {
    MailAccount,
} = require('../../models');
const {
    logTokenUsage,
    estimateTokens,
} = require('../../services/tokenUsageService');
const workloadScheduler = require('../../services/workloadScheduler');
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    resolveAiReplySignature,
} = require('../../services/mailAccountPresentationService');
const {
    DEFAULT_AI_TIMEOUT_MS,
    loadOperationalEmailForAiRoute,
    sendBusyJson,
    toProviderFetchError,
} = require('./shared');
const { getAiConfig } = require('./config');
const {
    buildChatCompletionsEndpoint,
    resolveBaseUrl,
    extractTextFromResponse,
    normalizeComposeTargetLanguage,
    stripPolishMarkdownFormatting,
} = require('../../services/smartPolishService');

function smartPolishRequestError(message, statusCode, code) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    return error;
}

function readModelField(record, field) {
    if (typeof record?.get === 'function') return record.get(field);
    return record?.[field];
}

async function loadSmartPolishContext(body = {}) {
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) {
        throw smartPolishRequestError('缺少润色文本参数', 400, 'INVALID_POLISH_TEXT');
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'emailId')) {
        throw smartPolishRequestError('页面版本已更新，请刷新后重试', 409, 'CLIENT_REFRESH_REQUIRED');
    }

    const emailId = Number(body.emailId);
    if (!Number.isInteger(emailId) || emailId <= 0) {
        throw smartPolishRequestError('无效的邮件 ID', 400, 'INVALID_EMAIL_ID');
    }

    const email = await loadOperationalEmailForAiRoute(emailId, {
        attributes: ['id', 'accountId', 'from', 'fromName', 'subject', 'body'],
        accountAttributes: ['id', 'email', 'removedAt', 'aiReplySignatureName'],
    });
    const signature = resolveAiReplySignature(email.MailAccount);
    const originalEmail = {
        id: readModelField(email, 'id'),
        accountId: readModelField(email, 'accountId'),
        from: readModelField(email, 'from'),
        fromName: readModelField(email, 'fromName'),
        subject: readModelField(email, 'subject'),
        body: readModelField(email, 'body'),
    };

    return {
        text,
        email: originalEmail,
        account: email.MailAccount,
        signature,
    };
}

async function reloadSmartPolishAccount(accountId, { requireActive = false } = {}) {
    const account = await MailAccount.findByPk(accountId, {
        attributes: ['id', 'email', 'isActive', 'removedAt', 'aiReplySignatureName'],
    });
    assertMailAccountOperational(account);
    if (requireActive && account.isActive === false) {
        throw smartPolishRequestError('该发件邮箱已停用', 400, 'MAIL_ACCOUNT_INACTIVE');
    }
    return {
        account,
        signature: resolveAiReplySignature(account),
    };
}

async function loadComposePolishContext(body = {}) {
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) {
        throw smartPolishRequestError('缺少润色文本参数', 400, 'INVALID_POLISH_TEXT');
    }
    const accountId = Number(body.accountId);
    if (!Number.isInteger(accountId) || accountId <= 0) {
        throw smartPolishRequestError('请选择有效的发件邮箱', 400, 'INVALID_ACCOUNT_ID');
    }
    const targetLanguage = normalizeComposeTargetLanguage(body.targetLanguage || 'English');
    if (!targetLanguage) {
        throw smartPolishRequestError('不支持的目标润色语言', 400, 'INVALID_TARGET_LANGUAGE');
    }
    const reloaded = await reloadSmartPolishAccount(accountId);
    if (reloaded.account.isActive === false) {
        throw smartPolishRequestError('该发件邮箱已停用', 400, 'MAIL_ACCOUNT_INACTIVE');
    }
    return {
        text,
        account: reloaded.account,
        signature: reloaded.signature,
        targetLanguage,
        recipientEmail: typeof body.recipientEmail === 'string' ? body.recipientEmail.trim().slice(0, 254) : '',
        recipientName: typeof body.recipientName === 'string' ? body.recipientName.trim().slice(0, 120) : '',
        subject: typeof body.subject === 'string' ? body.subject.trim().slice(0, 255) : '',
    };
}

function sendSmartPolishJsonError(res, error) {
    if (sendLifecycleError(res, error)) return true;
    if (workloadScheduler.isBusyError(error)) {
        sendBusyJson(res, error);
        return true;
    }
    if (Number.isFinite(error?.statusCode)) {
        res.status(error.statusCode).json({
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
        });
        return true;
    }
    return false;
}

// Polish text
// Helper: Check if error is retryable/failover-worthy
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

router.post('/polish', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), aiLimiter, async (req, res) => {
    try {
        const { text, style = 'professional' } = req.body;
        const candidates = workloadScheduler.resolveConfiguredFeatureCandidates(getAiConfig(), 'polish');
        if (!candidates.length) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }

        const result = await workloadScheduler.runFeature('polish', {
            candidates,
            run: async ({ provider, model, usedFallback, queueWaitMs }) => {
            const started = Date.now();
                const polished = await tryPolishWithProvider(text, provider, model, style);
                const polishedText = polished?.polished || (typeof polished === 'string' ? polished : '');
                const promptEst = estimateTokens(text);
                const completionEst = estimateTokens(polishedText);
                logTokenUsage({ usedFallback, queueWaitMs, durationMs: Date.now()-started,
                    feature: 'polish',
                    providerId: provider.id || provider.name,
                    model,
                    promptTokens: promptEst,
                    completionTokens: completionEst,
                    totalTokens: promptEst + completionEst,
                });
                return { polished };
            },
        });

        return res.json({
            polished: result.polished,
            ...(result.usedFallback ? { usedFallback: true } : {}),
        });
    } catch (error) {
        if (workloadScheduler.isBusyError(error)) {
            return sendBusyJson(res, error);
        }
        console.error('[Polish] Error:', error);
        res.status(500).json({ error: error.message || 'Polish failed' });
    }
});

// Smart Polish - Intelligent email reply formatting with translation
const smartPolish = require('../../services/smartPolishService').createSmartPolishService({
    getAiConfig: () => getAiConfig(), reloadAccount: reloadSmartPolishAccount,
});

function smartPolishTransport(req, res) {
    const controller = new AbortController();
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    req.once?.('aborted', abort);
    res.once?.('close', abort);
    if (req.aborted) abort();
    return { signal: controller.signal, deadline: Date.now() + DEFAULT_AI_TIMEOUT_MS,
        dispose() { req.removeListener?.('aborted', abort); res.removeListener?.('close', abort); } };
}

router.post('/ai/smart-polish', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), aiLimiter, async (req, res) => {
    const transport = smartPolishTransport(req, res);
    try {
        const {
            text,
            email,
            account,
            signature,
        } = await loadSmartPolishContext(req.body);
        if (transport.signal.aborted) return;
        const candidates = smartPolish.resolveCandidates();
        if (!candidates.length) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }

        console.log(`[Smart Polish] account=${account.id}, signatureSource=${signature.source}`);

        const result = await smartPolish.execute({ text, email, accountId: account.id, candidates,
            signal: transport.signal, deadline: transport.deadline });

        return res.json({
            ...result,
            ...(result.usedFallback ? { usedFallback: true } : {}),
        });
    } catch (error) {
        if (transport.signal.aborted) return;
        if (sendSmartPolishJsonError(res, error)) return;
        const { kind, status } = classifyError(error);
        console.error(`[Smart Polish] failed kind=${kind} status=${status ?? '-'}`);
        res.status(500).json({ error: error.message || 'Smart polish failed' });
    } finally { transport.dispose(); }
});

// Streaming Smart Polish - SSE endpoint for real-time text generation
router.post('/ai/smart-polish-stream', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), aiLimiter, async (req, res) => {
    const transport = smartPolishTransport(req, res);
    let context;
    let candidates;
    try {
        context = await loadSmartPolishContext(req.body);
        if (transport.signal.aborted) { transport.dispose(); return; }
        candidates = smartPolish.resolveCandidates();
        if (!candidates.length) {
            transport.dispose();
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }
    } catch (error) {
        transport.dispose();
        if (transport.signal.aborted) return;
        if (sendSmartPolishJsonError(res, error)) return;
        console.error('[Smart Polish Stream] Preflight error:', error);
        return res.status(500).json({ error: '智能润色预检失败' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (data) => {
        if (!transport.signal.aborted) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const sendErrorEvent = (data) => {
        res.write(`event: error\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
        const {
            text,
            email,
            account,
            signature,
        } = context;
        console.log(`[Smart Polish Stream] account=${account.id}, textLength=${text.length}, signatureSource=${signature.source}`);

        const streamResult = await smartPolish.execute({ text, email, accountId: account.id, candidates,
            signal: transport.signal, deadline: transport.deadline, sendEvent });

        sendEvent({
            done: true,
            ...streamResult,
            ...(streamResult.usedFallback ? { usedFallback: true } : {}),
        });
        res.end();
    } catch (error) {
        if (transport.signal.aborted) return;
        if (workloadScheduler.isBusyError(error)) {
            sendErrorEvent({ error: error.message || 'Streaming failed', code: 'AI_PROVIDER_BUSY', retryable: true });
            return res.end();
        }
        const { kind, status } = classifyError(error);
        console.error(`[Smart Polish Stream] failed kind=${kind} status=${status ?? '-'}`);
        sendErrorEvent({
            error: error.message || 'Streaming failed',
            ...(error.code ? { code: error.code } : {}),
            retryable: false,
        });
        res.end();
    } finally { transport.dispose(); }
});

// Streaming Smart Polish for proactive Compose (Support group & root only)
router.post('/ai/compose-polish-stream', authMiddleware, requirePermission(PERMISSIONS.EMAIL_COMPOSE), requirePermission(PERMISSIONS.AI_ASSIST_USE), aiLimiter, async (req, res) => {
    const transport = smartPolishTransport(req, res);
    let context;
    let candidates;
    try {
        context = await loadComposePolishContext(req.body);
        if (transport.signal.aborted) { transport.dispose(); return; }
        candidates = smartPolish.resolveCandidates();
        if (!candidates.length) {
            transport.dispose();
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }
    } catch (error) {
        transport.dispose();
        if (transport.signal.aborted) return;
        if (sendSmartPolishJsonError(res, error)) return;
        console.error('[Compose Polish Stream] Preflight error:', error);
        return res.status(500).json({ error: '写信智能润色预检失败' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (data) => {
        if (!transport.signal.aborted) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const sendErrorEvent = (data) => {
        res.write(`event: error\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
        const {
            text,
            account,
            signature,
            targetLanguage,
            recipientEmail,
            recipientName,
            subject,
        } = context;
        console.log(`[Compose Polish Stream] account=${account.id}, lang=${targetLanguage}, textLength=${text.length}, signatureSource=${signature.source}`);

        const streamResult = await smartPolish.execute({
            text,
            email: null,
            accountId: account.id,
            candidates,
            mode: 'compose',
            targetLanguage,
            recipientEmail,
            recipientName,
            subject,
            signal: transport.signal,
            deadline: transport.deadline,
            sendEvent,
        });

        sendEvent({
            done: true,
            ...streamResult,
            ...(streamResult.usedFallback ? { usedFallback: true } : {}),
        });
        res.end();
    } catch (error) {
        if (transport.signal.aborted) return;
        if (workloadScheduler.isBusyError(error)) {
            sendErrorEvent({ error: error.message || 'Streaming failed', code: 'AI_PROVIDER_BUSY', retryable: true });
            return res.end();
        }
        const { kind, status } = classifyError(error);
        console.error(`[Compose Polish Stream] failed kind=${kind} status=${status ?? '-'}`);
        sendErrorEvent({
            error: error.message || 'Streaming failed',
            ...(error.code ? { code: error.code } : {}),
            retryable: false,
        });
        res.end();
    } finally { transport.dispose(); }
});

// OpenAI-compatible polish function
async function polishWithOpenAICompatible(text, baseUrl, apiKey, model, style) {
    try {
        const endpoint = buildChatCompletionsEndpoint(baseUrl);
        await assertSafeHttpUrl(endpoint, { allowLoopback: getSafeAllowLoopback() });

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
        systemPrompt += ' Output ONLY the rewritten text as clean plain text without Markdown formatting (no **bold**, *italic*, __underline__, `code`, # headings, or [text](url) links). Do not include conversational filler. Preserve meaningful URLs, emails, order numbers, amounts, and normal punctuation/quotes.';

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
            redirect: 'error',
        }).catch(error => {
            throw toProviderFetchError(error);
        });

        if (!response.ok) {
            const errorText = await response.text();
            let errorMessage = `API request failed: ${response.status}`;
            try {
                const errorJson = JSON.parse(errorText);
                errorMessage = errorJson.error?.message || errorJson.message || errorMessage;
            } catch {
                errorMessage = `${errorMessage} - ${errorText.slice(0, 100)}`;
            }
            throw new Error(errorMessage);
        }

        const data = await response.json();
        const content = extractTextFromResponse(data);
        if (!content) {
            throw new Error('Invalid response format from API');
        }
        const cleaned = stripPolishMarkdownFormatting(content);
        if (!cleaned) {
            throw new Error('Invalid response format from API');
        }
        return cleaned;
    } catch (error) {
        console.error('[Polish API] Error:', error);
        throw error;
    }
}

module.exports = router;
