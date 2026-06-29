const aiRoutes = require('../../routes/ai');
const { loadConfig } = require('./config');

function buildRerankEndpoint(baseUrl) {
    const input = aiRoutes.resolveBaseUrl(String(baseUrl || '').trim());
    if (!input) return input;
    if (/\/rerank\/?$/i.test(input)) return input.replace(/\/+$/, '');

    try {
        const parsed = new URL(input);
        const pathnameRaw = parsed.pathname || '/';
        const pathname = pathnameRaw.replace(/\/+$/, '') || '/';
        const hasV1Segment = /(^|\/)v1(\/|$)/.test(pathname);
        const endpointPath = pathname === '/' || pathname === ''
            ? (hasV1Segment ? '/rerank' : '/v1/rerank')
            : (hasV1Segment ? `${pathname}/rerank` : `${pathname}/v1/rerank`);
        return `${parsed.origin}${endpointPath}`;
    } catch {
        const normalized = input.replace(/\/+$/, '');
        if (normalized.endsWith('/v1')) return `${normalized}/rerank`;
        return `${normalized}/v1/rerank`;
    }
}

function resolveRerankerProvider(config = loadConfig()) {
    if (config.reranker?.enabled === false) return null;
    const aiConfig = aiRoutes.getAiConfig();
    const provider = aiConfig.providers.find(item => item.id === config.reranker?.providerId && item.isActive);
    if (!provider || !config.reranker?.model) return null;
    return { provider, model: config.reranker.model };
}

function isRerankerConfigured(config = loadConfig()) {
    return Boolean(resolveRerankerProvider(config));
}

function evidenceToDocument(item) {
    const chunks = Array.isArray(item.chunks)
        ? item.chunks.map(chunk => [
            chunk.contentOriginal,
            chunk.contentZh,
            chunk.content,
        ].filter(Boolean).join('\n')).filter(Boolean)
        : [];

    return [
        `title: ${item.title || ''}`,
        `product: ${item.product || ''}`,
        `riskLevel: ${item.riskLevel || ''}`,
        `autoReplyAllowed: ${item.autoReplyAllowed === true}`,
        chunks.join('\n\n'),
    ].filter(Boolean).join('\n');
}

function parseRerankResponse(data) {
    const source = data?.results || data?.data?.results || data?.data || [];
    if (!Array.isArray(source)) return [];
    return source
        .map((item, fallbackIndex) => ({
            index: Number.isInteger(item.index) ? item.index : fallbackIndex,
            score: Number(item.relevance_score ?? item.relevanceScore ?? item.score ?? item.rank_score),
        }))
        .filter(item => Number.isInteger(item.index) && Number.isFinite(item.score));
}

function buildRerankMeta({ configured = true, error = null, results = [], config }) {
    const topScore = Number(results[0]?.score || 0);
    const secondScore = Number(results[1]?.score || 0);
    const scoreGap = Math.max(topScore - secondScore, 0);
    const minTopScore = Number(config.reranker?.minTopScore ?? 0.72);
    const minScoreGap = Number(config.reranker?.minScoreGap ?? 0.08);

    return {
        configured,
        error,
        topScore,
        scoreGap,
        minTopScore,
        minScoreGap,
        thresholdPassed: configured && !error && topScore >= minTopScore,
        scoreGapPassed: configured && !error && (results.length <= 1 || scoreGap >= minScoreGap),
        resultCount: results.length,
    };
}

async function rerankEvidence({ query, evidence, config = loadConfig() }) {
    const resolved = resolveRerankerProvider(config);
    if (!resolved) {
        const error = new Error('Reranker provider 未配置');
        error.code = 'RERANKER_NOT_CONFIGURED';
        throw error;
    }

    const endpoint = buildRerankEndpoint(resolved.provider.baseUrl);
    const documents = evidence.map(evidenceToDocument);
    const response = await aiRoutes.fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${resolved.provider.apiKey}`,
        },
        body: JSON.stringify({
            model: resolved.model,
            query,
            documents,
            top_n: Math.min(config.reranker?.finalTopK || 6, documents.length),
            return_documents: false,
        }),
    }, config.reranker?.timeoutMs || 8000);

    if (!response.ok) {
        const text = await response.text();
        throw new Error(`Reranker 请求失败: ${response.status} ${text.slice(0, 200)}`);
    }

    const data = await response.json();
    const rankings = parseRerankResponse(data)
        .filter(item => item.index >= 0 && item.index < evidence.length)
        .sort((a, b) => b.score - a.score);
    const ranked = rankings.map(item => ({
        ...evidence[item.index],
        rerankScore: item.score,
    }));
    const rankedIndices = new Set(rankings.map(item => item.index));
    const unranked = evidence.filter((_, index) => !rankedIndices.has(index));
    const items = [...ranked, ...unranked].slice(0, config.reranker?.finalTopK || 6);

    return {
        items,
        meta: buildRerankMeta({ results: rankings, config }),
    };
}

module.exports = {
    buildRerankEndpoint,
    parseRerankResponse,
    resolveRerankerProvider,
    isRerankerConfigured,
    rerankEvidence,
    buildRerankMeta,
};
