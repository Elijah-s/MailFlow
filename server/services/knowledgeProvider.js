'use strict';

const smartPolish = require('./smartPolishService');
const { stripThinkingBlocks } = require('../utils/extractJson');

// 构造可触发备用模型切换且不误判主供应商宕机的响应格式异常
function retryableResponseError(message) {
    const failure = new Error(message);
    failure.retryable = true;
    failure.affectsProviderHealth = false;
    return failure;
}

async function callProvider({ provider, model, messages, onDelta, signal, deadline, reasoningMode, stage, onSend, onUsage }) {
    const resolvedReasoningMode = typeof reasoningMode === 'function' ? reasoningMode({ provider, model, stage }) : reasoningMode;
    const stream = typeof onDelta === 'function';
    const payload = { model, messages, temperature: stream ? 0.3 : 0.2, ...(stream ? { stream: true } : {}),
        ...(provider.sendMaxTokens !== false && { max_tokens: provider.maxTokens || 4096 }),
        ...smartPolish.buildReasoningControlParams(model, resolvedReasoningMode) };
    const { providerRequest, readProviderBody } = smartPolish._internal;
    return providerRequest(provider, payload, async (response, sig) => {
        if (!stream || !response.ok) {
            const raw = await readProviderBody(response, sig);
            if (!response.ok) {
                const failure = new Error(`API request failed: ${response.status}`);
                failure.retryable = response.status === 429 || response.status >= 500;
                throw failure;
            }
            let data;
            try {
                data = JSON.parse(raw);
            } catch {
                console.warn(`[KnowledgeProvider] Invalid JSON body from AI: stage=${stage || 'unknown'} model=${model} rawLen=${raw.length}`);
                throw retryableResponseError('Invalid response format from API');
            }
            onUsage?.(data.usage);
            const rawText = smartPolish.extractTextFromResponse(data);
            const text = stripThinkingBlocks(rawText);
            if (!text) {
                const diag = smartPolish.describeEmptyAiResponse(data);
                console.warn(
                    `[KnowledgeProvider] Empty response from AI: stage=${stage || 'unknown'} model=${model} finishReason=${diag.finishReason} completionTokens=${diag.completionTokens} reasoningTokens=${diag.reasoningTokens}`
                );
                throw retryableResponseError('Invalid response format from API');
            }
            return { text, usage: data.usage };
        }
        let text = '';
        let usage;
        await readProviderBody(response, sig, line => {
            if (!line.startsWith('data:')) return;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') return;
            let data;
            try { data = JSON.parse(raw); } catch { return; }
            if (data.usage) { usage = data.usage; onUsage?.(usage); }
            const chunk = data.choices?.[0]?.delta?.content;
            if (typeof chunk === 'string' && chunk) { text += chunk; onDelta(chunk); }
        });
        if (!text) throw retryableResponseError('Invalid response format from API');
        return { text, usage };
    }, { signal, deadline, onSend });
}

module.exports = { callProvider };
