'use strict';

const FormData = require('form-data');
const { createClient } = require('../weknoraTransport');
const { fetchImage } = require('../knowledgeQa/weknoraClient');
const { failure } = require('./errors');
const { requestRaw, requestJson } = createClient({ write: true });
const { requestJson: requestRetrievalJson } = createClient();
const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;

async function listKnowledgeBases({ signal } = {}) {
    const result = await requestJson('GET', '/api/v1/knowledge-bases', undefined, signal);
    if (!Array.isArray(result.data)) throw failure('知识库列表返回了无效数据', 503);
    return result.data.map(row => ({ id: String(row.id), name: row.name || '' }));
}

async function listDocuments({ knowledgeBaseId, signal }) {
    const documents = [];
    for (let page = 1; ; page += 1) {
        const result = await requestJson('GET', `/api/v1/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/knowledge?page=${page}&page_size=100`, undefined, signal);
        if (!Array.isArray(result.data) || !Number.isFinite(result.total)) throw failure('文档列表返回了无效数据', 503);
        documents.push(...result.data.map(row => ({ knowledgeId: String(row.id), fileName: row.file_name || row.title,
            parseStatus: row.parse_status, updatedAt: row.updated_at })));
        if (!result.data.length || documents.length >= result.total) return documents;
    }
}

async function getDocument({ knowledgeId, signal }) {
    const result = await requestJson('GET', `/api/v1/knowledge/${encodeURIComponent(knowledgeId)}`, undefined, signal);
    if (!result.data?.id) throw failure('文档状态返回了无效数据', 503);
    return { knowledgeId: String(result.data.id), parseStatus: result.data.parse_status };
}

async function downloadDocument({ knowledgeId, signal }) {
    const result = await requestRaw('GET', `/api/v1/knowledge/${encodeURIComponent(knowledgeId)}/download`, undefined, signal, { maxBytes: MAX_DOCUMENT_BYTES });
    return result.body.toString('utf8');
}

async function uploadDocument({ knowledgeBaseId, fileName, markdown, signal }) {
    const form = new FormData();
    form.append('file', Buffer.from(markdown), { filename: fileName, contentType: 'text/markdown' });
    const result = await requestJson('POST', `/api/v1/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/knowledge/file`, undefined, signal,
        { rawBody: form.getBuffer(), headers: form.getHeaders() });
    if (!result.data?.id) throw failure('上传结果缺少文档标识，请检查知识库', 503);
    return { knowledgeId: String(result.data.id) };
}

async function deleteDocument({ knowledgeId, signal }) {
    await requestRaw('DELETE', `/api/v1/knowledge/${encodeURIComponent(knowledgeId)}`, undefined, signal);
}

async function search({ query, knowledgeBaseIds, signal }) {
    const result = await requestJson('POST', '/api/v1/knowledge-search', { query, knowledge_base_ids: knowledgeBaseIds }, signal);
    if (!Array.isArray(result.data)) throw failure('检索返回了无效数据', 503);
    return result.data.map(row => ({ knowledgeId: String(row.knowledge_id), title: row.knowledge_title || '', score: Number(row.score) || 0 }));
}

async function searchPublishedCorpus({ query, knowledgeIds, signal }) {
    // KB scope is resolved with the restricted write key before this call. Mixing KB ids here would re-include the old version.
    const result = await requestRetrievalJson('POST', '/api/v1/knowledge-search', { query, knowledge_ids: knowledgeIds }, signal);
    if (!Array.isArray(result.data)) throw failure('检索返回了无效数据', 503);
    return result.data.map(row => ({ knowledgeId: String(row.knowledge_id), title: row.knowledge_title || '', score: Number(row.score) || 0 }));
}

module.exports = { listKnowledgeBases, listDocuments, getDocument, downloadDocument, uploadDocument, deleteDocument, search, searchPublishedCorpus, fetchImage, MAX_DOCUMENT_BYTES };
