const knowledge = require('./knowledge');
const { loadConfig } = require('./config');
const { isRerankerConfigured, rerankEvidence, buildRerankMeta } = require('./reranker');

function attachRerankMeta(items, meta) {
    Object.defineProperty(items, 'rerankMeta', {
        value: meta,
        enumerable: false,
        configurable: true,
    });
    return items;
}

async function retrieveEvidence({ originalQuery, zhQuery, product, limit = 6, config = loadConfig() }) {
    const original = String(originalQuery || '').trim();
    const zh = String(zhQuery || '').trim();
    const queries = [original, zh].filter(Boolean);
    const seen = new Set();
    const results = [];
    const finalLimit = Math.min(Number(limit) || config.reranker?.finalTopK || 6, 20);
    const candidateLimit = Math.max(
        finalLimit,
        Number(config.reranker?.topK || config.retrieval?.topKKeyword || finalLimit)
    );

    for (const query of queries) {
        const articles = await knowledge.keywordSearch(query, { product, limit: candidateLimit });
        for (const article of articles) {
            if (seen.has(article.id)) continue;
            seen.add(article.id);
            const data = article.toJSON();
            results.push({
                articleId: data.id,
                title: data.title,
                product: data.product,
                riskLevel: data.riskLevel,
                autoReplyAllowed: data.autoReplyAllowed,
                knowledgeVersion: data.knowledgeVersion,
                score: query === original ? 0.75 : 0.55,
                chunks: data.chunks || [],
            });
        }
    }

    if (results.length === 0) {
        return attachRerankMeta([], buildRerankMeta({ configured: false, results: [], config }));
    }

    if (config.reranker?.enabled === false) {
        return attachRerankMeta(
            results.slice(0, finalLimit),
            buildRerankMeta({ configured: false, error: 'reranker_disabled', results: [], config })
        );
    }

    if (!isRerankerConfigured(config)) {
        return attachRerankMeta(
            results.slice(0, finalLimit),
            buildRerankMeta({ configured: false, error: 'reranker_not_configured', results: [], config })
        );
    }

    try {
        const reranked = await rerankEvidence({
            query: original || zh,
            evidence: results.slice(0, candidateLimit),
            config,
        });
        return attachRerankMeta(reranked.items.slice(0, finalLimit), reranked.meta);
    } catch (error) {
        return attachRerankMeta(
            results.slice(0, finalLimit),
            buildRerankMeta({ configured: true, error: error.message, results: [], config })
        );
    }
}

module.exports = {
    retrieveEvidence,
    attachRerankMeta,
};
