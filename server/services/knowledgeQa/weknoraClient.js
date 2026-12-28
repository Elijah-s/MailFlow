'use strict';

const { createClient, failure, MAX_IMAGE_BYTES, IMAGE_TYPES } = require('../weknoraTransport');
const { requestRaw, requestJson } = createClient();

function parseScore(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string' && raw.trim() === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}

async function search({ query, knowledgeBaseIds, knowledgeIds, signal, timeoutMs, retry = true, budget } = {}) {
    const kbIds = Array.isArray(knowledgeBaseIds) ? knowledgeBaseIds.filter(Boolean) : [];
    const docIds = Array.isArray(knowledgeIds) ? knowledgeIds.filter(Boolean) : [];
    if (kbIds.length > 0 && docIds.length > 0) {
        throw failure('知识库检索参数冲突：knowledgeBaseIds 与 knowledgeIds 不能同时非空', 400);
    }
    if (signal?.aborted) {
        throw failure('知识库服务暂时不可用', 503);
    }
    if (budget && typeof budget.consumeHttp === 'function' && !budget.consumeHttp()) {
        return [];
    }

    const body = docIds.length > 0
        ? { query, knowledge_ids: docIds }
        : { query, knowledge_base_ids: Array.isArray(knowledgeBaseIds) ? knowledgeBaseIds : [] };
    const options = timeoutMs !== undefined ? { timeoutMs } : undefined;
    const runAttempt = () => requestJson('POST', '/api/v1/knowledge-search', body, signal, options);

    // The WeKnora embedding runner occasionally stalls once; a single retry recovers it when permitted and within budget.
    const result = await runAttempt().catch(error => {
        if (retry === false || signal?.aborted) throw error;
        if (budget) {
            if (typeof budget.canConsumeHttp === 'function' && !budget.canConsumeHttp()) throw error;
            if (typeof budget.consumeHttp === 'function' && !budget.consumeHttp()) throw error;
        }
        return runAttempt();
    });
    if (!Array.isArray(result?.data)) throw failure('知识库服务暂时不可用', 503);
    return result.data
        .map(row => ({
            id: String(row.id),
            knowledgeId: row.knowledge_id,
            knowledgeBaseId: row.knowledge_base_id,
            title: row.knowledge_title || '',
            content: typeof row.content === 'string' ? row.content.trim() : '',
            score: parseScore(row.score),
        }))
        .filter(row => row.content);
}

async function listKnowledgeBases({ signal } = {}) {
    const result = await requestJson('GET', '/api/v1/knowledge-bases', undefined, signal);
    if (!Array.isArray(result?.data)) throw failure('知识库服务暂时不可用', 503);
    return result.data.map(row => ({ id: String(row.id), name: row.name || '' }));
}

async function fetchImage({ knowledgeBaseId, ref, signal }) {
    const path = `/api/v1/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/files?file_path=${encodeURIComponent(ref)}`;
    const result = await requestRaw('GET', path, undefined, signal, { maxBytes: MAX_IMAGE_BYTES, accept: IMAGE_TYPES });
    if (!result.body.length) throw failure('知识库服务暂时不可用', 503);
    return result;
}

module.exports = { search, listKnowledgeBases, fetchImage };
