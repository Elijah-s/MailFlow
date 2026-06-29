const aiRoutes = require('../../routes/ai');
const { sequelize } = require('../../models');
const { loadConfig } = require('./config');
const { sha256 } = require('./knowledge');

function buildEmbeddingsEndpoint(baseUrl) {
    const input = aiRoutes.resolveBaseUrl(String(baseUrl || '').trim());
    if (!input) return input;
    if (/\/embeddings\/?$/i.test(input)) return input.replace(/\/+$/, '');

    try {
        const parsed = new URL(input);
        const pathnameRaw = parsed.pathname || '/';
        const pathname = pathnameRaw.replace(/\/+$/, '') || '/';
        const hasV1Segment = /(^|\/)v1(\/|$)/.test(pathname);
        const endpointPath = pathname === '/' || pathname === ''
            ? (hasV1Segment ? '/embeddings' : '/v1/embeddings')
            : (hasV1Segment ? `${pathname}/embeddings` : `${pathname}/v1/embeddings`);
        return `${parsed.origin}${endpointPath}`;
    } catch {
        const normalized = input.replace(/\/+$/, '');
        if (normalized.endsWith('/v1')) return `${normalized}/embeddings`;
        return `${normalized}/v1/embeddings`;
    }
}

function resolveEmbeddingProvider(config = loadConfig()) {
    const aiConfig = aiRoutes.getAiConfig();
    const provider = aiConfig.providers.find(item => item.id === config.embedding?.providerId && item.isActive);
    if (!provider || !config.embedding?.model) return null;
    return { provider, model: config.embedding.model };
}

async function embedTexts(texts, config = loadConfig()) {
    const resolved = resolveEmbeddingProvider(config);
    if (!resolved) {
        const error = new Error('Embedding provider 未配置');
        error.code = 'EMBEDDING_NOT_CONFIGURED';
        throw error;
    }

    const endpoint = buildEmbeddingsEndpoint(resolved.provider.baseUrl);
    const response = await aiRoutes.fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${resolved.provider.apiKey}`,
        },
        body: JSON.stringify({
            model: resolved.model,
            input: texts,
        }),
    }, config.embedding?.timeoutMs || 30000);

    if (!response.ok) {
        const text = await response.text();
        throw new Error(`Embedding 请求失败: ${response.status} ${text.slice(0, 200)}`);
    }

    const data = await response.json();
    const vectors = data.data?.map(item => item.embedding);
    if (!Array.isArray(vectors) || vectors.length !== texts.length) {
        throw new Error('Embedding 响应格式不正确');
    }
    return vectors;
}

function toVectorLiteral(vector) {
    return `[${vector.map(value => Number(value).toFixed(8)).join(',')}]`;
}

async function updateChunkEmbeddings(chunks, config = loadConfig()) {
    if (!chunks.length) return { updated: 0 };
    const texts = chunks.map(chunk => `${chunk.contentOriginal || ''}\n${chunk.contentZh || ''}\n${chunk.content || ''}`.trim());
    const vectors = await embedTexts(texts, config);

    for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        await sequelize.query(
            `UPDATE "KnowledgeChunks"
             SET "embedding" = :embedding::vector,
                 "embeddingModel" = :model,
                 "embeddingDim" = :dimension,
                 "embeddingHash" = :hash,
                 "updatedAt" = NOW()
             WHERE id = :id`,
            {
                replacements: {
                    id: chunk.id,
                    embedding: toVectorLiteral(vectors[index]),
                    model: config.embedding.model,
                    dimension: vectors[index].length,
                    hash: sha256(JSON.stringify(vectors[index])),
                },
            }
        );
    }

    return { updated: chunks.length };
}

module.exports = {
    buildEmbeddingsEndpoint,
    resolveEmbeddingProvider,
    embedTexts,
    updateChunkEmbeddings,
};
