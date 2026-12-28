'use strict';

const { DEFAULT_AI_TIMEOUT_MS, fetchWithTimeout } = require('./aiFetch');
const {
    buildChatCompletionsEndpoint,
    translateWithOpenAICompatible,
    extractTextFromResponse,
    buildTranslationReasoningParams,
    describeEmptyAiResponse,
} = require('./smartPolishService');

function translationFormatError(message) {
    const error = new Error(message);
    error.code = 'AI_TRANSLATION_FORMAT';
    return error;
}

function splitSourceText(text) {
    const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];

    const byBlankLines = normalized
        .split(/\n\s*\n+/)
        .map(p => p.trim())
        .filter(Boolean);
    if (byBlankLines.length > 1) return byBlankLines;

    const bySingleLines = normalized
        .split(/\n+/)
        .map(p => p.trim())
        .filter(Boolean);
    if (bySingleLines.length > 1) return bySingleLines;

    return [normalized];
}

function hardSplitText(text, maxLength) {
    const input = String(text || '');
    if (input.length <= maxLength) return [input];

    const parts = [];
    let start = 0;
    while (start < input.length) {
        const end = Math.min(start + maxLength, input.length);
        if (end === input.length) {
            parts.push(input.slice(start));
            break;
        }

        const windowStart = Math.max(start, end - 80);
        const window = input.slice(windowStart, end);
        const lastSpace = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'), window.lastIndexOf('\t'));
        const splitAt = lastSpace >= 0 ? windowStart + lastSpace : end;

        parts.push(input.slice(start, splitAt));
        start = splitAt;
    }
    return parts;
}

async function mapWithConcurrency(items, limit, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;
    let failed = false;
    let failure;

    const workers = Array.from({ length: Math.max(1, limit) }, async () => {
        while (nextIndex < items.length && !failed) {
            const current = nextIndex++;
            try {
                results[current] = await mapper(items[current], current);
            } catch (error) {
                if (!failed) failure = error;
                failed = true;
            }
        }
    });

    await Promise.all(workers);
    if (failed) throw failure;
    return results;
}

function extractJsonCandidate(content) {
    const raw = String(content || '').trim();
    if (!raw) return raw;

    const jsonMatch = raw.match(/```json\s*([\s\S]*?)\s*```/i) || raw.match(/```\s*([\s\S]*?)\s*```/);
    if (jsonMatch?.[1]) return jsonMatch[1].trim();

    const firstBracket = raw.indexOf('[');
    const lastBracket = raw.lastIndexOf(']');
    if (firstBracket >= 0 && lastBracket > firstBracket) {
        return raw.slice(firstBracket, lastBracket + 1).trim();
    }

    return raw;
}

function tryRepairTranslationJson(jsonStr) {
    if (!jsonStr) return null;

    // Strategy 1: Locate each {"original":...,"translated":...} object by finding
    // key anchors and extracting the value between them using brace-depth tracking.
    const segments = [];
    const braceStarts = [];
    for (let i = 0; i < jsonStr.length; i++) {
        if (jsonStr[i] === '{') braceStarts.push(i);
    }

    for (const start of braceStarts) {
        let depth = 0;
        let end = -1;
        for (let i = start; i < jsonStr.length; i++) {
            if (jsonStr[i] === '{') depth++;
            else if (jsonStr[i] === '}') {
                depth--;
                if (depth === 0) { end = i; break; }
            }
        }
        if (end === -1) continue;

        const objStr = jsonStr.slice(start, end + 1);
        if (!objStr.includes('"original"') || !objStr.includes('"translated"')) continue;

        try {
            const obj = JSON.parse(objStr);
            if (typeof obj.original === 'string' && typeof obj.translated === 'string') {
                segments.push({ original: obj.original, translated: obj.translated });
            }
        } catch {
            // JSON.parse failed on this object — extract values between key anchors
            const extracted = extractFieldsBetweenKeys(objStr);
            if (extracted) segments.push(extracted);
        }
    }

    if (segments.length > 0) return segments;

    // Strategy 2: Try fixing unescaped control characters and re-parse
    // eslint-disable-next-line no-control-regex -- intentionally strips raw control characters before JSON parsing
    const repaired = jsonStr.replace(/[\x00-\x1f]/g, (ch) => {
        if (ch === '\n') return '\\n';
        if (ch === '\r') return '\\r';
        if (ch === '\t') return '\\t';
        return '';
    });

    try {
        const parsed = JSON.parse(repaired);
        if (Array.isArray(parsed)) return parsed;
    } catch {
        // The repaired text is still not valid JSON.
    }

    return null;
}

function extractFieldsBetweenKeys(objStr) {
    // Find "original" : "..." and "translated" : "..." by locating the key,
    // then scanning forward for the value string (handling the case where the
    // value itself contains unescaped quotes that broke JSON.parse).
    const origValue = extractValueAfterKey(objStr, 'original');
    const transValue = extractValueAfterKey(objStr, 'translated');
    if (origValue !== null && transValue !== null) {
        return { original: origValue, translated: transValue };
    }
    return null;
}

function extractValueAfterKey(objStr, key) {
    const keyPattern = new RegExp(`"${key}"\\s*:\\s*"`);
    const keyMatch = keyPattern.exec(objStr);
    if (!keyMatch) return null;

    const valueStart = keyMatch.index + keyMatch[0].length;
    // Scan forward to find the closing quote — respect escape sequences
    let i = valueStart;
    while (i < objStr.length) {
        if (objStr[i] === '\\') { i += 2; continue; }
        if (objStr[i] === '"') break;
        i++;
    }
    if (i >= objStr.length) return null;

    const raw = objStr.slice(valueStart, i);
    // Unescape standard JSON escape sequences
    try {
        return JSON.parse(`"${raw}"`);
    } catch {
        return raw.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
}

function parseSegmentedMarkerOutput(output, markerPrefix, expectedCount) {
    const text = String(output || '');
    const re = new RegExp(`<<<${markerPrefix}_(\\\\d+)>>>`, 'g');

    const hits = [];
    let match;
    while ((match = re.exec(text)) !== null) {
        hits.push({ index: Number(match[1]), start: match.index, end: re.lastIndex });
    }

    if (hits.length === 0) return null;

    const results = new Array(expectedCount).fill('');
    for (let i = 0; i < hits.length; i++) {
        const cur = hits[i];
        const next = hits[i + 1];
        const contentStart = cur.end;
        const contentEnd = next ? next.start : text.length;
        const chunk = text.slice(contentStart, contentEnd).trim();
        if (Number.isFinite(cur.index) && cur.index >= 0 && cur.index < expectedCount) {
            results[cur.index] = chunk;
        }
    }

    return results;
}

async function translateAlignedByMarkersWithOpenAICompatible(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true, execution = {}) {
    execution.signal?.throwIfAborted();
    const paragraphs = splitSourceText(text);
    if (paragraphs.length === 0) return [];

    if (paragraphs.length === 1) {
        const translated = await translateWithOpenAICompatible(paragraphs[0], baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, { ...execution, stage:'markers' });
        return [{ original: paragraphs[0], translated: String(translated || '').trim() }];
    }

    const languageMap = {
        'zh-CN': 'Simplified Chinese',
        'zh-TW': 'Traditional Chinese',
        'en': 'English',
    };

    const targetLangName = languageMap[targetLanguage] || 'Simplified Chinese';
    const markerPrefix = 'SEG';

    const segmentsText = paragraphs
        .map((p, i) => `<<<${markerPrefix}_${i}>>>\n${p}`)
        .join('\n\n');

    const prompt = `Translate each segment to ${targetLangName}.\n` +
        `Return ONLY the translated segments with the SAME markers, in the SAME order.\n` +
        `Rules:\n` +
        `- Output format must be:\n` +
        `  <<<${markerPrefix}_0>>>\n  <translation>\n  <<<${markerPrefix}_1>>>\n  <translation>\n  ...\n` +
        `- Do NOT wrap with markdown/code fences.\n` +
        `- Do NOT add any explanation text.\n\n---\n\nSegments:\n${segmentsText}`;

    // NOTE: The prompt already contains the target language, but we still pass targetLanguage
    // so the underlying translator keeps consistent behavior (e.g., system-wide language mapping).
    const translatedAll = await translateWithOpenAICompatible(prompt, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, { ...execution, stage: 'markers' });
    const parsed = parseSegmentedMarkerOutput(translatedAll, markerPrefix, paragraphs.length);

    if (!parsed) {
        throw translationFormatError('Failed to parse marker-aligned translation');
    }

    return paragraphs.map((original, i) => ({
        original,
        translated: String(parsed[i] || '').trim(),
    }));
}

// Helper to chunk text for parallel processing
function chunkText(text, maxLength = 1500) {
    const paragraphs = splitSourceText(text);
    if (paragraphs.length === 0) return [];

    const chunks = [];
    let currentChunk = '';

    for (const paragraph of paragraphs) {
        const part = paragraph + '\n\n';

        if (currentChunk.length + part.length > maxLength && currentChunk.trim().length > 0) {
            chunks.push(currentChunk.trim());
            currentChunk = '';
        }

        if (part.length > maxLength) {
            const hardParts = hardSplitText(paragraph, maxLength);
            for (const hp of hardParts) {
                if (hp.trim()) chunks.push(hp.trim());
            }
            continue;
        }

        currentChunk += part;
    }

    if (currentChunk.trim().length > 0) {
        chunks.push(currentChunk.trim());
    }

    return chunks;
}

// OpenAI-compatible structured translation function (Main Entry)
async function translateStructureWithOpenAICompatible(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true, execution = {}) {
    execution.signal?.throwIfAborted();
    const input = String(text || '');

    // 结构化翻译需同时输出原文与译文（约 2~2.5 倍输出），单块控制在 4000~4500 字符以内，
    // 防止在 8192 输出预算下被截断或因推理模型消耗配额返回空正文。
    const chunkSize = input.length <= 4500 ? input.length : 4000;
    const chunks = chunkText(input, chunkSize);

    if (chunks.length <= 1) {
        const chunk = chunks[0] || input;
        try {
            return await translateStructureChunk(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, execution);
        } catch (err) {
            if (err.code === 'AI_TRANSLATION_FORMAT') {
                console.warn('[Translation] Structured JSON invalid; falling back to plain translation for single chunk');
                try {
                    return await translateAlignedByMarkersWithOpenAICompatible(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, execution);
                } catch (fallbackErr) {
                    if (fallbackErr.code !== 'AI_TRANSLATION_FORMAT') throw fallbackErr;
                    console.warn('[Translation] Marker alignment failed. Using whole-chunk translation.');
                    const translated = await translateWithOpenAICompatible(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, execution);
                    return [{ original: chunk, translated: String(translated || '').trim() }];
                }
            }
            throw err;
        }
    }

    console.log(`[Translation] Splitting text into ${chunks.length} chunks (size≈${chunkSize})...`);

    // Bounded concurrency; many public providers queue concurrent requests per key anyway.
    const concurrency = Math.min(2, chunks.length);
    const results = await mapWithConcurrency(chunks, concurrency, async (chunk, index) => {
        try {
            return await translateStructureChunk(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, execution);
        } catch (err) {
            // If structured JSON parsing fails, fall back to plain translation so users don't see JSON errors.
            if (err.code === 'AI_TRANSLATION_FORMAT') {
                console.warn(`[Translation] Chunk ${index} JSON invalid; falling back to marker-aligned translation...`);
                return translateAlignedByMarkersWithOpenAICompatible(chunk, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, execution);
            }
            throw err;
        }
    });

    // 3. Merging
    return results.flat();
}

// Actual API call for a single chunk
async function translateStructureChunk(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true, execution = {}) {
    execution.signal?.throwIfAborted();
    const endpoint = buildChatCompletionsEndpoint(baseUrl);

    const languageMap = {
        'zh-CN': 'Simplified Chinese',
        'zh-TW': 'Traditional Chinese',
        'en': 'English',
    };

    const targetLangName = languageMap[targetLanguage] || 'Simplified Chinese';

    const systemPrompt = `Translate the email text to ${targetLangName}.
Return ONLY a JSON array of objects: [{"original":"...","translated":"..."}, ...].
Rules:
- Keep paragraph boundaries (do not merge unrelated parts).
- "original" must be the exact source text for that segment.`;

    // Build messages - some APIs (like Tongyi Qianwen) don't support 'system' role
    // Combine system prompt with user message for broader compatibility
    const messages = [
        {
            role: 'user',
            content: `${systemPrompt}\n\n---\n\nText to translate:\n${text}`,
        },
    ];

    let finish;
    let data;
    try {
        const response = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model: model,
                messages: messages,
                temperature: 0,
                ...(sendMaxTokens && { max_tokens: maxTokens }),
                ...buildTranslationReasoningParams(model),
            }),
        }, timeoutMs, { ...execution, onSend: () => { finish = execution.startUsage?.('body_chunk'); } });

        if (!response.ok) {
            await response.text();
            throw new Error('API request failed: ' + response.status);
        }

        data = await response.json();
        finish?.(data.usage, messages[0].content, extractTextFromResponse(data));
    } finally { finish?.(); }
    const content = extractTextFromResponse(data)?.trim();

    if (!content) {
        const diag = describeEmptyAiResponse(data);
        console.warn(
            `[Translation] Empty response from AI: model=${model} finishReason=${diag.finishReason} completionTokens=${diag.completionTokens} reasoningTokens=${diag.reasoningTokens}`
        );
        // 因 max_tokens 截断导致空正文时，先尝试更小粒度的分段降级，并在仍失败时允许回退备用模型
        if (String(diag.finishReason || '').toLowerCase() === 'length') {
            const truncatedError = translationFormatError('Empty response from AI (truncated by max_tokens)');
            truncatedError.retryable = true;
            truncatedError.affectsProviderHealth = false;
            throw truncatedError;
        }
        // 非截断空响应直接标记可回退，交由网关切换备用模型而不污染主供应商健康状态
        const emptyError = new Error('Empty response from AI');
        emptyError.retryable = true;
        emptyError.affectsProviderHealth = false;
        throw emptyError;
    }

    const jsonStr = extractJsonCandidate(content);

    let parsed;
    try {
        parsed = JSON.parse(jsonStr);
    } catch {
        parsed = tryRepairTranslationJson(jsonStr);
        if (!parsed) {
            console.error('Failed to parse structured translation JSON');
            throw translationFormatError('Invalid JSON response');
        }
        console.log(`[Translation] JSON repaired successfully, ${parsed.length} segments recovered`);
    }

    if (!Array.isArray(parsed)) {
        throw translationFormatError('Invalid JSON response');
    }

    console.log(`[Translation] Parsed ${parsed.length} segments from model response`);

    const validatedSegments = parsed.map((segment, index) => {
        if (!segment.original || segment.original.trim() === '') {
            console.warn(`[Translation] Segment ${index} missing original text`);
            return {
                original: segment.original || '',
                translated: segment.translated || ''
            };
        }
        return {
            original: segment.original,
            translated: segment.translated || ''
        };
    });

    const hasEmptyOriginals = validatedSegments.some(s => !s.original || s.original.trim() === '');
    if (hasEmptyOriginals) {
        console.warn('[Translation] Some segments have empty original text. Attempting intelligent reconstruction...');

        let sourceParagraphs = text.split(/\n\n+/).map(p => p.trim()).filter(Boolean);

        if (sourceParagraphs.length < validatedSegments.length) {
            const altSplit = text.split(/\n+/).map(p => p.trim()).filter(Boolean);
            sourceParagraphs = altSplit;
        }

        if (Math.abs(sourceParagraphs.length - validatedSegments.length) > validatedSegments.length * 0.3) {
            const sentenceSplit = text.split(/[.!?。！？]+\s+/).map(p => p.trim()).filter(Boolean);
            if (Math.abs(sentenceSplit.length - validatedSegments.length) < Math.abs(sourceParagraphs.length - validatedSegments.length)) {
                sourceParagraphs = sentenceSplit;
            }
        }

        console.log(`[Translation] Source has ${sourceParagraphs.length} segments, AI returned ${validatedSegments.length} segments`);

        const reconstructed = [];
        let sourceIdx = 0;

        for (let i = 0; i < validatedSegments.length; i++) {
            const segment = validatedSegments[i];

            if (segment.original && segment.original.trim()) {
                reconstructed.push(segment);
                const matchIdx = sourceParagraphs.findIndex((p, idx) =>
                    idx >= sourceIdx && p === segment.original
                );
                if (matchIdx >= 0) {
                    sourceIdx = matchIdx + 1;
                }
                continue;
            }

            if (sourceIdx < sourceParagraphs.length) {
                reconstructed.push({
                    original: sourceParagraphs[sourceIdx],
                    translated: segment.translated
                });
                sourceIdx++;
                console.log(`[Translation] Filled segment ${i} with source paragraph ${sourceIdx - 1}`);
            } else {
                console.warn(`[Translation] Ran out of source paragraphs at segment ${i}, keeping translation only`);
                reconstructed.push({
                    original: '',
                    translated: segment.translated
                });
            }
        }

        if (sourceIdx < sourceParagraphs.length) {
            console.log(`[Translation] ${sourceParagraphs.length - sourceIdx} source paragraphs were merged by AI`);
        }

        return reconstructed;
    }

    return validatedSegments;
}

async function translateByParagraphsWithOpenAICompatible(text, baseUrl, apiKey, model, targetLanguage, maxTokens = 8192, timeoutMs = DEFAULT_AI_TIMEOUT_MS, sendMaxTokens = true, execution = {}) {
    execution.signal?.throwIfAborted();
    const paragraphs = splitSourceText(text);
    if (paragraphs.length === 0) return [];

    // Avoid excessive API calls on extremely fragmented emails.
    const MAX_SEGMENTS = 60;
    const segments = paragraphs.length <= MAX_SEGMENTS ? paragraphs : chunkText(text, 1500);

    const translatedList = await mapWithConcurrency(segments, 3, async (segmentText) => {
        const translated = await translateWithOpenAICompatible(segmentText, baseUrl, apiKey, model, targetLanguage, maxTokens, timeoutMs, sendMaxTokens, { ...execution, stage: 'paragraph' });
        return String(translated || '').trim();
    });

    return segments.map((original, i) => ({
        original,
        translated: translatedList[i] || ''
    }));
}

module.exports = {
    translationFormatError,
    tryRepairTranslationJson,
    translateStructureWithOpenAICompatible,
    translateByParagraphsWithOpenAICompatible,
};
