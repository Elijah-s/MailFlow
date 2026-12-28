'use strict';

const { Op } = require('sequelize');

function matches(row, where = {}) {
    return Object.entries(where).every(([key, value]) => {
        if (!value || typeof value !== 'object') return row[key] === value;
        if (value[Op.in]) return value[Op.in].includes(row[key]);
        if (value[Op.lt]) return row[key] < value[Op.lt];
        return false;
    });
}

function fakeModels() {
    const rows = [];
    const Revision = {
        async create(values) {
            const row = { id: String(rows.length + 1), createdAt: new Date(), updatedAt: new Date(), ...values };
            row.update = async changes => { Object.assign(row, changes, { updatedAt: new Date() }); return row; };
            rows.push(row);
            return row;
        },
        async findByPk(id) { return rows.find(row => row.id === id) || null; },
        async findAll({ where = {}, limit } = {}) { return rows.filter(row => matches(row, where)).slice().reverse().slice(0, limit); },
        async update(values, { where }) {
            const found = rows.filter(row => matches(row, where));
            for (const row of found) {
                if (values.status === 'publishing' && rows.some(other => other.id !== row.id && other.status === 'publishing'
                    && other.knowledgeBaseId === row.knowledgeBaseId && other.fileName === row.fileName)) {
                    throw Object.assign(new Error('duplicate publishing topic'), { name: 'SequelizeUniqueConstraintError' });
                }
                await row.update(values);
            }
            return [found.length];
        },
    };
    return { rows, KnowledgeDocumentRevision: Revision, User: { findAll: async () => [{ id: 1, displayName: '测试管理员', username: 'test' }] } };
}

function fakeClient({ markdown = '# GammaApp 退款\n\n退款挽留赠送 300 积分。\n', parseStatus = 'completed' } = {}) {
    const documents = new Map([['old', { knowledgeId: 'old', fileName: '退款.md', parseStatus, markdown }]]);
    const calls = [];
    let nextId = 0;
    const client = {
        documents, calls,
        async listKnowledgeBases() { return [{ id: 'kb', name: 'GammaApp' }]; },
        async listDocuments() { return [...documents.values()]; },
        async downloadDocument({ knowledgeId }) { calls.push(['download', knowledgeId]); return documents.get(knowledgeId).markdown; },
        async getDocument({ knowledgeId }) {
            calls.push(['get', knowledgeId]);
            if (!documents.has(knowledgeId)) throw Object.assign(new Error('not found'), { upstreamStatus: 404 });
            return documents.get(knowledgeId);
        },
        async uploadDocument({ fileName, markdown: content }) {
            const knowledgeId = `new-${++nextId}`;
            calls.push(['upload', knowledgeId]);
            documents.set(knowledgeId, { knowledgeId, fileName, markdown: content, parseStatus: 'completed' });
            return { knowledgeId };
        },
        async deleteDocument({ knowledgeId }) { calls.push(['delete', knowledgeId]); documents.delete(knowledgeId); },
        async search() {
            calls.push(['search']);
            return [...documents.values()].reverse().map(doc => ({ knowledgeId: doc.knowledgeId, title: doc.fileName, score: 1 }));
        },
    };
    client.searchPublishedCorpus = args => client.search(args);
    return client;
}

const ai = {
    async edit({ document }) { return { found: true, document: document.replace('300', '500'), summary: '退款挽留改为500积分', verifyQuestions: ['退款挽留送多少积分？', '年订阅退款怎么挽留？'] }; },
    async questions() { return ['退款挽留送多少积分？', '年订阅退款怎么挽留？']; },
    async createTopic() { return { title: '发票问题', summary: '新建发票问题主题', body: '## 能开发票吗？\n\n**回复话术**：\n\n可以，请提供抬头。', verifyQuestions: ['能开发票吗？', '发票怎么开？'] }; },
};

module.exports = { fakeModels, fakeClient, ai };
