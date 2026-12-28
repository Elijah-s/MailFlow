const express = require('express');
const router = express.Router();
const {
    authMiddleware,
} = require('../../middleware/auth');
const {
    requireAiChatAccess,
} = require('../../middleware/permissions');
const {
    aiLimiter,
} = require('../../middleware/rateLimit');
const {
    assertSafeHttpUrl,
    getSafeAllowLoopback,
} = require('../../utils/ssrfGuard');
const {
    startUsage,

} = require('../../services/tokenUsageService');
const workloadScheduler = require('../../services/workloadScheduler');
const {
    DEFAULT_AI_TIMEOUT_MS,
    fetchWithTimeout,
    sendBusyJson,
    toProviderFetchError,
} = require('./shared');
const { getAiConfig } = require('./config');
const {
    buildChatCompletionsEndpoint,
    resolveBaseUrl,
    extractTextFromResponse,
} = require('../../services/smartPolishService');

// ============================================
// Chat API with Gemini Function Calling
// ============================================

const { TOOL_DECLARATIONS, executeTool } = require('../../services/chatTools');
const { getAuthorizedAnalyticsAccountIds } = require('../../services/analyticsScopeService');

/**
 * POST /api/ai/chat
 * AI 对话接口，支持 OpenAI 兼容格式和 Gemini 原生 Function Calling
 */
router.post('/chat', authMiddleware, requireAiChatAccess, aiLimiter, async (req, res) => {
    try {
        const { messages, model, providerId, enableTools = true } = req.body;

        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({ error: '消息不能为空' });
        }

        const candidates = workloadScheduler.resolveChatCandidates(getAiConfig(), { providerId, model });
        if (!candidates.length) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }
        const authorizedAccountIds = await getAuthorizedAnalyticsAccountIds(req.user);
        const toolContext = { authorizedAccountIds };
        const result = await workloadScheduler.runFeature('chat', {
            candidates,
            run: async ({ provider, model: selectedModel, usedFallback, queueWaitMs }) => {
                const meter = () => startUsage({ feature: 'chat', stage: 'conversation', providerId: provider.id || provider.name,
                    model: selectedModel, usedFallback, queueWaitMs });
                const baseUrl = resolveBaseUrl(provider.baseUrl);
                const timeoutMs = Number.isFinite(provider.timeoutMs) ? provider.timeoutMs : DEFAULT_AI_TIMEOUT_MS;

                const isGeminiNative = selectedModel.toLowerCase().includes('gemini') &&
                    baseUrl.includes('generativelanguage.googleapis.com');
                const isGeminiProxy = selectedModel.toLowerCase().includes('gemini') &&
                    !isGeminiNative && enableTools;

                console.log(`[Chat] Provider: ${provider.name}, Model: ${selectedModel}, Gemini Native: ${isGeminiNative}, Gemini Proxy: ${isGeminiProxy}, Tools: ${enableTools}`);

                let responseText = '';
                let toolCalls = [];

                if (isGeminiNative) {
                    const geminiResult = await handleGeminiChat({
                        messages,
                        model: selectedModel,
                        baseUrl,
                        apiKey: provider.apiKey,
                        enableTools,
                        timeoutMs,
                        toolContext, meter
                    });
                    responseText = geminiResult.responseText;
                    toolCalls = geminiResult.toolCalls;
                } else if (isGeminiProxy) {
                    const proxyResult = await handlePromptBasedFunctionCalling({
                        messages,
                        model: selectedModel,
                        baseUrl,
                        apiKey: provider.apiKey,
                        timeoutMs,
                        sendMaxTokens: provider.sendMaxTokens !== false,
                        maxTokens: provider.maxTokens || 4096,
                        toolContext, meter
                    });
                    responseText = proxyResult.responseText;
                    toolCalls = proxyResult.toolCalls;
                } else {
                    const openAiResult = await handleOpenAICompatibleChat({
                        messages,
                        model: selectedModel,
                        baseUrl,
                        apiKey: provider.apiKey,
                        enableTools,
                        timeoutMs,
                        sendMaxTokens: provider.sendMaxTokens !== false,
                        maxTokens: provider.maxTokens || 4096,
                        toolContext, meter
                    });
                    responseText = openAiResult.responseText;
                    toolCalls = openAiResult.toolCalls;
                }

                console.log(`[Chat] Response generated, tool calls: ${toolCalls.length}, text length: ${responseText.length}`);

                return {
                    response: responseText,
                    model: selectedModel,
                    toolCalls,
                };
            },
        });

        res.json({
            response: result.response,
            model: result.model,
            toolCalls: result.toolCalls?.length ? result.toolCalls : undefined
        });

    } catch (error) {
        if (workloadScheduler.isBusyError(error)) {
            return sendBusyJson(res, error);
        }
        console.error('[Chat] Error:', error);
        res.status(500).json({
            error: error.message || 'Chat 请求失败',
            detail: error.cause?.message
        });
    }
});

/**
 * Gemini 原生 API 调用（支持 Function Calling）
 */
async function handleGeminiChat({ messages, model, baseUrl, apiKey, enableTools, timeoutMs, toolContext, meter }) {
    // 构建 Gemini generateContent 端点
    // 支持格式: baseUrl/models/{model}:generateContent 或 baseUrl/v1/models/{model}:generateContent
    let endpoint;
    if (baseUrl.includes('/v1/') || baseUrl.endsWith('/v1')) {
        endpoint = `${baseUrl.replace(/\/$/, '')}/models/${model}:generateContent`;
    } else {
        endpoint = `${baseUrl.replace(/\/$/, '')}/v1/models/${model}:generateContent`;
    }

    console.log(`[Chat Gemini] Endpoint: ${endpoint}`);

    // 系统指令
    const systemInstruction = `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。
当用户询问数据相关问题时，你应该调用提供的工具来获取实时数据，然后基于数据回答问题。
请用简洁、专业的中文回答问题。如果需要展示数据，请使用清晰的格式（如表格、列表等）。
当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`;

    // 转换消息格式为 Gemini 格式
    const contents = messages.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
    }));

    // 构建请求体
    const requestBody = {
        contents,
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 4096
        }
    };

    // 添加工具定义（Gemini 格式）
    if (enableTools && TOOL_DECLARATIONS.length > 0) {
        requestBody.tools = [{
            functionDeclarations: TOOL_DECLARATIONS.map(tool => ({
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters
            }))
        }];
    }

    const toolCalls = [];
    const maxIterations = 5;
    let iteration = 0;

    while (iteration < maxIterations) {
        iteration++;

        console.log(`[Chat Gemini] Iteration ${iteration}, contents length: ${requestBody.contents.length}`);

        let finish;
        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey
            },
            body: JSON.stringify(requestBody)
        }, timeoutMs, { onSend: () => { finish = meter?.(); } }).catch(error => { finish?.(); throw error; });

        if (!response.ok) {
            finish?.();
            const errorText = await response.text();
            console.error(`[Chat Gemini] API error status=${response.status}`);
            throw new Error(`Gemini API 请求失败: ${response.status} - ${errorText.slice(0, 100)}`);
        }

        const data = await response.json().catch(err => { finish?.(); throw err; });
        finish?.(data.usage || data.usageMetadata, JSON.stringify(requestBody), extractTextFromResponse(data));
        const candidate = data.candidates?.[0];

        if (!candidate) {
            console.warn(`[Chat Gemini] No candidate in response`);
            break;
        }

        const content = candidate.content;
        const parts = content?.parts || [];

        // 检查是否有 function call
        const functionCallParts = parts.filter(p => p.functionCall);

        if (functionCallParts.length > 0) {
            console.log(`[Chat Gemini] Function calls detected:`, functionCallParts.map(p => p.functionCall.name));

            // 执行所有函数调用
            const functionResponses = [];

            for (const part of functionCallParts) {
                const fc = part.functionCall;
                const toolResult = await executeTool(fc.name, fc.args || {}, toolContext);

                toolCalls.push({
                    name: fc.name,
                    arguments: fc.args || {},
                    result: toolResult
                });

                functionResponses.push({
                    functionResponse: {
                        name: fc.name,
                        response: toolResult
                    }
                });
            }

            // 将模型的 function call 响应和我们的 function response 添加到 contents
            requestBody.contents.push({
                role: 'model',
                parts: functionCallParts
            });
            requestBody.contents.push({
                role: 'user',
                parts: functionResponses
            });

            // 继续循环以获取最终回答
        } else {
            // 没有 function call，提取文本响应
            const textParts = parts.filter(p => p.text);
            const responseText = textParts.map(p => p.text).join('');
            return { responseText, toolCalls };
        }
    }

    // 如果循环结束还没返回，返回空响应
    return { responseText: '', toolCalls };
}

/**
 * OpenAI 兼容 API 调用（支持 Function Calling）
 */
async function handleOpenAICompatibleChat({ messages, model, baseUrl, apiKey, enableTools, timeoutMs, sendMaxTokens, maxTokens, toolContext, meter }) {
    const endpoint = buildChatCompletionsEndpoint(baseUrl);

    // 系统提示
    const systemPrompt = {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。
当用户询问数据相关问题时，你应该调用提供的工具来获取实时数据，然后基于数据回答问题。
请用简洁、专业的中文回答问题。如果需要展示数据，请使用清晰的格式（如表格、列表等）。
当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };

    // 转换消息格式
    const formattedMessages = messages.map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content
    }));

    // 构建请求体
    const requestBody = {
        model,
        messages: [systemPrompt, ...formattedMessages],
        temperature: 0.7
    };

    // 添加工具
    if (enableTools && TOOL_DECLARATIONS.length > 0) {
        requestBody.tools = TOOL_DECLARATIONS.map(tool => ({
            type: 'function',
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters
            }
        }));
        requestBody.tool_choice = 'auto';
    }

    if (sendMaxTokens) {
        requestBody.max_tokens = maxTokens;
    }

    const toolCalls = [];
    const maxIterations = 5;
    let iteration = 0;

    while (iteration < maxIterations) {
        iteration++;

        let finish;
        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify(requestBody)
        }, timeoutMs, { onSend: () => { finish = meter?.(); } }).catch(error => { finish?.(); throw error; });

        if (!response.ok) {
            finish?.();
            await response.text();
            console.error(`[Chat OpenAI] API error status=${response.status}`);
            throw new Error(`OpenAI API 请求失败: ${response.status}`);
        }

        const data = await response.json().catch(err => { finish?.(); throw err; });
        finish?.(data.usage || data.usageMetadata, JSON.stringify(requestBody), extractTextFromResponse(data));
        const message = data.choices?.[0]?.message;

        if (!message) {
            // 可能是 Gemini 格式的响应
            const responseText = extractTextFromResponse(data) || '';
            return { responseText, toolCalls };
        }

        // 检查工具调用
        if (message.tool_calls && message.tool_calls.length > 0) {
            console.log(`[Chat OpenAI] Tool calls detected:`, message.tool_calls.map(tc => tc.function?.name));

            const toolResults = [];

            for (const toolCall of message.tool_calls) {
                const toolName = toolCall.function?.name;
                let toolArgs = {};

                try {
                    toolArgs = JSON.parse(toolCall.function?.arguments || '{}');
                } catch {
                    console.warn(`[Chat OpenAI] Failed to parse tool arguments`);
                }

                const toolResult = await executeTool(toolName, toolArgs, toolContext);

                toolCalls.push({
                    name: toolName,
                    arguments: toolArgs,
                    result: toolResult
                });

                toolResults.push({
                    tool_call_id: toolCall.id,
                    role: 'tool',
                    content: JSON.stringify(toolResult)
                });
            }

            // 更新消息
            requestBody.messages = [
                ...requestBody.messages,
                message,
                ...toolResults
            ];
        } else {
            // 没有工具调用，返回文本响应
            return { responseText: message.content || '', toolCalls };
        }
    }

    return { responseText: '', toolCalls };
}

/**
 * 基于提示词的 Function Calling 模拟
 * 用于不支持原生 Function Calling 的 API（如部分反代）
 */
async function handlePromptBasedFunctionCalling({ messages, model, baseUrl, apiKey, timeoutMs, sendMaxTokens, maxTokens, toolContext, meter }) {
    const endpoint = buildChatCompletionsEndpoint(baseUrl);

    // 构建工具描述
    const toolDescriptions = TOOL_DECLARATIONS.map(tool => {
        const paramsDesc = tool.parameters?.properties
            ? Object.entries(tool.parameters.properties).map(([key, val]) =>
                `  - ${key}: ${val.description}${val.enum ? ` (可选值: ${val.enum.join(', ')})` : ''}`
            ).join('\n')
            : '  (无参数)';
        return `### ${tool.name}\n${tool.description}\n参数:\n${paramsDesc}`;
    }).join('\n\n');

    // 系统提示 - 包含工具定义和调用格式说明
    const systemPrompt = {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。

## 可用工具
你可以调用以下工具来获取实时数据：

${toolDescriptions}

## 工具调用格式
当你需要调用工具时，请输出以下 JSON 格式（必须是有效的 JSON）：
\`\`\`json
{"tool_call": {"name": "工具名称", "arguments": {参数对象}}}
\`\`\`

例如查询今日工单：
\`\`\`json
{"tool_call": {"name": "get_ticket_list", "arguments": {"startDate": "2025-12-22", "endDate": "2025-12-22"}}}
\`\`\`

## 重要规则
1. 当用户询问数据相关问题时，必须先调用工具获取数据
2. 每次只输出一个工具调用，等待工具返回结果后再继续
3. 收到工具结果后，基于数据用中文回答用户问题
4. 使用清晰的格式展示数据（表格、列表等）

当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };

    // 转换消息格式
    const formattedMessages = messages.map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content
    }));

    const allMessages = [systemPrompt, ...formattedMessages];
    const toolCalls = [];
    const maxIterations = 5;
    let iteration = 0;

    while (iteration < maxIterations) {
        iteration++;

        const requestBody = {
            model,
            messages: allMessages,
            temperature: 0.7
        };

        if (sendMaxTokens) {
            requestBody.max_tokens = maxTokens;
        }

        console.log(`[Chat Prompt-FC] Iteration ${iteration}, messages: ${allMessages.length}`);

        let finish;
        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify(requestBody)
        }, timeoutMs, { onSend: () => { finish = meter?.(); } }).catch(error => { finish?.(); throw error; });

        if (!response.ok) {
            finish?.();
            await response.text();
            console.error(`[Chat Prompt-FC] API error status=${response.status}`);
            throw new Error(`API 请求失败: ${response.status}`);
        }

        const data = await response.json().catch(err => { finish?.(); throw err; });
        finish?.(data.usage || data.usageMetadata, JSON.stringify(requestBody), extractTextFromResponse(data));
        const responseText = extractTextFromResponse(data) || '';

        console.log(`[Chat Prompt-FC] Response received length=${responseText.length}`);

        // 检测是否有工具调用请求
        const toolCallMatch = responseText.match(/```json\s*\n?\s*(\{"tool_call"[\s\S]*?\})\s*\n?\s*```/);

        if (toolCallMatch) {
            try {
                const toolCallJson = JSON.parse(toolCallMatch[1]);
                const toolName = toolCallJson.tool_call?.name;
                const toolArgs = toolCallJson.tool_call?.arguments || {};

                console.log(`[Chat Prompt-FC] Tool call detected: ${toolName}`, toolArgs);

                // 执行工具
                const toolResult = await executeTool(toolName, toolArgs, toolContext);

                toolCalls.push({
                    name: toolName,
                    arguments: toolArgs,
                    result: toolResult
                });

                // 将 AI 响应和工具结果添加到消息历史
                allMessages.push({
                    role: 'assistant',
                    content: responseText
                });
                allMessages.push({
                    role: 'user',
                    content: `工具 ${toolName} 的执行结果：\n\`\`\`json\n${JSON.stringify(toolResult, null, 2)}\n\`\`\`\n\n请根据以上数据回答用户的问题。`
                });

                // 继续循环获取最终回答
            } catch (e) {
                console.warn(`[Chat Prompt-FC] Failed to parse tool call:`, e.message);
                // 解析失败，直接返回响应
                return { responseText, toolCalls };
            }
        } else {
            // 没有工具调用，返回最终响应
            return { responseText, toolCalls };
        }
    }

    return { responseText: '', toolCalls };
}

/**
 * POST /api/chat/stream
 * 流式 AI 对话接口 (SSE)
 */
router.post('/chat/stream', authMiddleware, requireAiChatAccess, aiLimiter, async (req, res) => {
    try {
        const { messages, model, providerId, enableTools = true } = req.body;

        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({ error: '消息不能为空' });
        }

        const candidates = workloadScheduler.resolveChatCandidates(getAiConfig(), { providerId, model });
        if (!candidates.length) {
            return res.status(400).json({ error: '未配置 AI 服务商' });
        }
        const authorizedAccountIds = await getAuthorizedAnalyticsAccountIds(req.user);
        const toolContext = { authorizedAccountIds };

        // 设置 SSE 响应头
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');

        // 辅助函数：发送 SSE 事件
        const sendEvent = (event, data) => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const result = await workloadScheduler.runFeature('chat_stream', {
            candidates,
            run: async ({ provider, model: selectedModel, usedFallback, queueWaitMs }) => {
                const meter = () => startUsage({ feature: 'chat', stage: 'conversation', providerId: provider.id || provider.name,
                    model: selectedModel, usedFallback, queueWaitMs });
                const baseUrl = resolveBaseUrl(provider.baseUrl);
                const isGeminiProxy = selectedModel.toLowerCase().includes('gemini');

                console.log(`[Chat Stream] Provider: ${provider.name}, Model: ${selectedModel}, Tools: ${enableTools}`);

                const endpoint = buildChatCompletionsEndpoint(baseUrl);
                const systemPrompt = isGeminiProxy && enableTools
                    ? buildPromptBasedFCSystemPrompt()
                    : buildNormalSystemPrompt();

                const formattedMessages = messages.map(m => ({
                    role: m.role === 'assistant' ? 'assistant' : 'user',
                    content: m.content
                }));

                const allMessages = [systemPrompt, ...formattedMessages];
                const toolCalls = [];
                let fullContent = '';
                const maxIterations = 10;
                let iteration = 0;

                while (iteration < maxIterations) {
                    iteration++;

                    const requestBody = {
                        model: selectedModel,
                        messages: allMessages,
                        temperature: 0.7,
                        stream: true
                    };

                    if (!isGeminiProxy && enableTools && TOOL_DECLARATIONS.length > 0) {
                        requestBody.tools = TOOL_DECLARATIONS.map(tool => ({
                            type: 'function',
                            function: {
                                name: tool.name,
                                description: tool.description,
                                parameters: tool.parameters
                            }
                        }));
                        requestBody.tool_choice = 'auto';
                    }

                    if (provider.sendMaxTokens !== false) {
                        requestBody.max_tokens = provider.maxTokens || 4096;
                    }

                    console.log(`[Chat Stream] Iteration ${iteration}, streaming request...`);

                    await assertSafeHttpUrl(endpoint, { allowLoopback: getSafeAllowLoopback() });
                    const streamController = new AbortController();
                    const streamTimeoutId = setTimeout(() => streamController.abort(), 300000);
                    streamTimeoutId.unref?.();
                    const onClientClose = () => streamController.abort();
                    if (typeof req.once === 'function') {
                        req.once('close', onClientClose);
                    }
                    const cleanupStreamGuards = () => {
                        clearTimeout(streamTimeoutId);
                        if (typeof req.off === 'function') {
                            req.off('close', onClientClose);
                        } else if (typeof req.removeListener === 'function') {
                            req.removeListener('close', onClientClose);
                        }
                    };
                    let response, usage;
                    const finish = meter();
                    try {
                        response = await fetch(endpoint, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Authorization': `Bearer ${provider.apiKey}`
                            },
                            body: JSON.stringify(requestBody),
                            redirect: 'error',
                            signal: streamController.signal,
                        }).catch(error => {
                            throw toProviderFetchError(error);
                        });
                    } catch (err) {
                        finish();
                        cleanupStreamGuards();
                        throw err;
                    }

                    if (!response.ok) {
                        finish();
                        cleanupStreamGuards();
                        await response.text();
                        console.error(`[Chat Stream] API error status=${response.status}`);
                        throw new Error(`API 请求失败: ${response.status}`);
                    }

                    const reader = response.body.getReader();
                    const decoder = new TextDecoder();
                    let buffer = '';
                    let currentContent = '';
                    const currentToolCalls = [];

                    try {
                        while (true) {
                            if (res.writableEnded || streamController.signal.aborted) {
                                await reader.cancel().catch(() => {});
                                break;
                            }
                            const { done, value } = await reader.read();
                            if (done) break;

                            buffer += decoder.decode(value, { stream: true });
                            const lines = buffer.split('\n');
                            buffer = lines.pop() || '';

                            for (const line of lines) {
                                if (line.startsWith('data: ')) {
                                    const data = line.slice(6);
                                    if (data === '[DONE]') continue;

                                    try {
                                        const parsed = JSON.parse(data);
                                        if (parsed.usage) usage = parsed.usage;
                                        const delta = parsed.choices?.[0]?.delta;

                                        if (delta?.content) {
                                            currentContent += delta.content;
                                            fullContent += delta.content;
                                            sendEvent('content', { content: delta.content });
                                        }

                                        if (delta?.tool_calls) {
                                            for (const tc of delta.tool_calls) {
                                                const idx = tc.index || 0;
                                                if (!currentToolCalls[idx]) {
                                                    currentToolCalls[idx] = { id: tc.id, function: { name: '', arguments: '' } };
                                                }
                                                if (tc.function?.name) {
                                                    currentToolCalls[idx].function.name += tc.function.name;
                                                }
                                                if (tc.function?.arguments) {
                                                    currentToolCalls[idx].function.arguments += tc.function.arguments;
                                                }
                                            }
                                        }
                                    } catch {
                                        // Ignore malformed chunks
                                    }
                                }
                            }
                        }
                    } finally {
                        finish(usage, JSON.stringify(requestBody), currentContent);
                        cleanupStreamGuards();
                    }

                    if (currentToolCalls.length > 0) {
                        console.log(`[Chat Stream] Native FC: ${currentToolCalls.length} tool calls detected`);
                        sendEvent('tool_start', { count: currentToolCalls.length });

                        const toolResults = [];
                        for (const tc of currentToolCalls) {
                            let args = {};
                            try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* ignore malformed tool arguments */ }

                            const toolResult = await executeTool(tc.function.name, args, toolContext);
                            toolCalls.push({ name: tc.function.name, arguments: args, result: toolResult });
                            sendEvent('tool_result', { name: tc.function.name, result: toolResult });

                            toolResults.push({
                                tool_call_id: tc.id,
                                role: 'tool',
                                content: JSON.stringify(toolResult)
                            });
                        }

                        const formattedToolCalls = currentToolCalls.map(tc => ({
                            id: tc.id,
                            type: 'function',
                            function: {
                                name: tc.function.name,
                                arguments: tc.function.arguments
                            }
                        }));

                        allMessages.push({
                            role: 'assistant',
                            content: currentContent || null,
                            tool_calls: formattedToolCalls
                        });
                        allMessages.push(...toolResults);

                        sendEvent('clear_content', { type: 'clear_content', iteration: iteration + 1 });
                        fullContent = '';
                        continue;
                    }

                    if (isGeminiProxy && enableTools) {
                        const toolCallMatch = currentContent.match(/```json\s*\n?\s*(\{"tool_call"[\s\S]*?\})\s*\n?\s*```/);
                        if (toolCallMatch) {
                            try {
                                const toolCallJson = JSON.parse(toolCallMatch[1]);
                                const toolName = toolCallJson.tool_call?.name;
                                const toolArgs = toolCallJson.tool_call?.arguments || {};

                                sendEvent('tool_start', { count: 1 });
                                const toolResult = await executeTool(toolName, toolArgs, toolContext);
                                toolCalls.push({ name: toolName, arguments: toolArgs, result: toolResult });
                                sendEvent('tool_result', { name: toolName, result: toolResult });

                                allMessages.push({ role: 'assistant', content: currentContent });
                                allMessages.push({
                                    role: 'user',
                                    content: `工具 ${toolName} 的执行结果：\n\`\`\`json\n${JSON.stringify(toolResult, null, 2)}\n\`\`\`\n\n请根据以上数据回答用户的问题。`
                                });

                                sendEvent('clear_content', { type: 'clear_content', iteration: iteration + 1 });
                                fullContent = '';
                                continue;
                            } catch {
                                // Ignore malformed tool call envelopes
                            }
                        }
                    }

                    console.log(`[Chat Stream] Iteration ${iteration} complete, no more tool calls. Final content length: ${fullContent.length}`);
                    break;
                }

                return {
                    model: selectedModel,
                    toolCalls,
                };
            },
        });

        sendEvent('done', {
            model: result.model,
            toolCalls: result.toolCalls?.length ? result.toolCalls : undefined
        });
        res.end();

    } catch (error) {
        if (workloadScheduler.isBusyError(error)) {
            res.write(`event: error\ndata: ${JSON.stringify({ error: error.message, code: 'AI_PROVIDER_BUSY', retryable: true })}\n\n`);
            res.end();
            return;
        }
        console.error('[Chat Stream] Error:', error);
        try {
            res.write(`event: error\ndata: ${JSON.stringify({ error: error.message })}\n\n`);
            res.end();
        } catch {
            // 响应已关闭
        }
    }
});

// 辅助函数：构建普通系统提示
function buildNormalSystemPrompt() {
    return {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。你可以帮助用户查询工单统计、客服数据、邮件信息等。
当用户询问数据相关问题时，你应该调用提供的工具来获取实时数据，然后基于数据回答问题。
请用简洁、专业的中文回答问题。

## 图表输出格式（重要！必须遵守！）
当返回的数据包含多个项目的数值对比时，**必须**使用以下图表格式输出，禁止使用 Markdown 表格：

:::chart
{"type":"bar","title":"图表标题","data":[{"name":"项目1","value":10},{"name":"项目2","value":20}]}
:::

支持的图表类型：
- bar: 柱状图（默认），适合对比数据、排名、工作量统计
- line: 折线图，适合时间趋势
- pie: 饼图，适合占比分布

**必须使用图表的场景**：
- 客服/用户工作量统计 → bar 柱状图
- 问题类型/分类统计 → pie 饼图
- 日期趋势数据 → line 折线图
- 包含"统计"、"分布"、"趋势"、"对比"关键词的查询

只有当数据只有1-2项且用户明确要求文字说明时，才使用纯文字回复。

当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };
}

// 辅助函数：构建提示词模拟 FC 的系统提示
function buildPromptBasedFCSystemPrompt() {
    const toolDescriptions = TOOL_DECLARATIONS.map(tool => {
        const paramsDesc = tool.parameters?.properties
            ? Object.entries(tool.parameters.properties).map(([key, val]) =>
                `  - ${key}: ${val.description}${val.enum ? ` (可选值: ${val.enum.join(', ')})` : ''}`
            ).join('\n')
            : '  (无参数)';
        return `### ${tool.name}\n${tool.description}\n参数:\n${paramsDesc}`;
    }).join('\n\n');

    return {
        role: 'system',
        content: `你是一个智能邮件工单系统的助手。

## 可用工具
${toolDescriptions}

## 工具调用格式
当你需要调用工具时，请输出以下 JSON 格式：
\`\`\`json
{"tool_call": {"name": "工具名称", "arguments": {参数对象}}}
\`\`\`

## 图表输出格式（重要！必须遵守！）
当返回的数据包含多个项目的数值对比时，**必须**使用以下图表格式，禁止使用 Markdown 表格：

:::chart
{"type":"bar","title":"图表标题","data":[{"name":"项目1","value":10},{"name":"项目2","value":20}]}
:::

图表类型：bar(柱状图-默认), line(折线图), pie(饼图)

**必须使用图表**：工作量统计→bar，分类统计→pie，趋势→line

## 规则
1. 查询数据相关问题必须先调用工具
2. 每次只输出一个工具调用
3. 收到工具结果后基于数据回答问题
4. 统计类数据必须使用图表格式输出

当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
    };
}

/**
 * GET /api/ai/chat/tools
 * 获取可用工具列表（供前端显示）
 */
router.get('/chat/tools', authMiddleware, requireAiChatAccess, (req, res) => {
    res.json({
        tools: TOOL_DECLARATIONS.map(t => ({
            name: t.name,
            description: t.description
        }))
    });
});

module.exports = router;
