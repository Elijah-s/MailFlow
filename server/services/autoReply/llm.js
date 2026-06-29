const aiRoutes = require('../../routes/ai');

function resolveProvider(providerId) {
    const config = aiRoutes.getAiConfig();
    return config.providers.find(provider => provider.id === providerId && provider.isActive);
}

async function callChat({ providerId, model, messages, temperature = 0.2, maxTokens = 2000 }) {
    const provider = resolveProvider(providerId);
    if (!provider || !model) {
        const error = new Error('自动回复模型未配置');
        error.code = 'MODEL_NOT_CONFIGURED';
        throw error;
    }

    const endpoint = aiRoutes.buildChatCompletionsEndpoint(provider.baseUrl);
    const response = await aiRoutes.fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify({
            model,
            messages,
            temperature,
            ...(provider.sendMaxTokens !== false && { max_tokens: Math.min(maxTokens, provider.maxTokens || maxTokens) }),
        }),
    }, 90_000);

    if (!response.ok) {
        const text = await response.text();
        throw new Error(`AI 请求失败: ${response.status} ${text.slice(0, 200)}`);
    }

    const data = await response.json();
    const content = aiRoutes.extractTextFromResponse(data);
    if (!content) throw new Error('AI 响应为空');
    return content;
}

async function callMultimodal({ systemPrompt, userPrompt, images = [], audios = [], config }) {
    const multimodalConfig = config.model?.multimodal || {};
    const providerId = multimodalConfig.provider || 'openai';
    const model = multimodalConfig.model || 'gpt-4o';
    const temperature = multimodalConfig.temperature ?? 0;
    const maxTokens = multimodalConfig.maxTokens || 1500;

    const provider = resolveProvider(providerId);
    if (!provider) {
        throw new Error(`多模态 provider 未配置: ${providerId}`);
    }

    const contentParts = [{ type: 'text', text: userPrompt }];

    for (const img of images) {
        contentParts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mime};base64,${img.base64}` },
        });
    }

    // Gemini 原生支持音频；其他 provider 跳过音频
    if (providerId === 'gemini' || providerId === 'vertex') {
        for (const aud of audios) {
            contentParts.push({
                type: 'audio',
                source: { mime_type: aud.mime, data: aud.base64 },
            });
        }
    }

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: contentParts },
    ];

    const endpoint = aiRoutes.buildChatCompletionsEndpoint(provider.baseUrl);
    const response = await aiRoutes.fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify({
            model,
            messages,
            temperature,
            response_format: { type: 'json_object' },
            max_tokens: maxTokens,
        }),
    }, 120_000);

    if (!response.ok) {
        const text = await response.text();
        throw new Error(`多模态 AI 请求失败: ${response.status} ${text.slice(0, 200)}`);
    }

    const data = await response.json();
    const content = aiRoutes.extractTextFromResponse(data);
    if (!content) throw new Error('多模态 AI 响应为空');

    return parseJsonLoose(content);
}

function parseJsonLoose(text) {
    const raw = String(text || '').trim();
    try {
        return JSON.parse(raw);
    } catch {
        const match = raw.match(/\{[\s\S]*\}/);
        if (!match) throw new Error('AI 未返回 JSON');
        return JSON.parse(match[0]);
    }
}

module.exports = {
    callChat,
    callMultimodal,
    parseJsonLoose,
};
