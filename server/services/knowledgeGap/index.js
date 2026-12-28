'use strict';

const { Op } = require('sequelize');
const { failure } = require('../knowledgeAdmin/errors');
const { createSignalCollector } = require('./signals');
const { createGroupingService, topicDto, withGapLock } = require('./grouping');

function gapEnabled(env = process.env) {
    return env.KNOWLEDGE_ENABLED === 'true' && !['false', '0', 'off', 'no'].includes(String(env.KNOWLEDGE_GAP_ENABLED ?? 'true').trim().toLowerCase());
}

function createKnowledgeGapService({ models = require('../../models'), collector, grouper,
    getAiConfig = () => require('../aiConfigStore').getAiConfig(), enabled = gapEnabled, now = () => new Date(),
    logger = console } = {}) {
    const { sequelize, KnowledgeGapTopic: Topic, KnowledgeGapSignal: Signal, KnowledgeDocumentRevision: Revision } = models;
    const collect = collector || createSignalCollector({ models });
    const groupingService = grouper || createGroupingService({ models, getAiConfig });
    let running = null;
    let state = { status: 'idle', lastRunAt: null, error: null };

    function start() {
        if (!enabled()) throw failure('知识库缺口整理未启用', 503);
        if (running) return { status: 'already_running' };
        const runAt = now();
        state = { status: 'running', lastRunAt: runAt, error: null };
        running = Promise.resolve().then(async () => {
            await collect({ now: runAt });
            const result = await groupingService.group({ now: runAt });
            state = { status: 'completed', lastRunAt: runAt, error: null, ...result };
        }).catch(error => {
            state = { status: error.deferred ? 'deferred' : 'failed', lastRunAt: runAt,
                error: error.deferred ? 'AI 服务繁忙，信号已保留，请稍后重新整理' : '缺口整理失败，请查看服务日志后重试' };
            logger.error('[Knowledge Gap] Grouping failed:', error.message);
        }).finally(() => { running = null; });
        return { status: 'running' };
    }

    async function list({ knowledgeBaseId, status = 'open' } = {}) {
        if (knowledgeBaseId !== undefined && (typeof knowledgeBaseId !== 'string' || !knowledgeBaseId.trim() || knowledgeBaseId.length > 64)) {
            throw failure('知识库编号无效', 400);
        }
        if (!['open', 'resolved', 'ignored', 'all'].includes(status)) throw failure('缺口状态无效', 400);
        const topics = await Topic.findAll({ where: {
            ...(knowledgeBaseId ? { knowledgeBaseId } : {}), ...(status === 'all' ? {} : { status }),
        }, order: [['signalCount', 'DESC'], ['lastSeenAt', 'DESC'], ['id', 'ASC']] });
        return { topics: topics.map(topicDto), grouping: { ...state } };
    }

    async function change(id, action, userId, revisionId) {
        if (!/^[1-9]\d*$/.test(String(id)) || (action === 'link-revision' && !/^[1-9]\d*$/.test(String(revisionId)))) throw failure('编号无效', 400);
        return withGapLock(sequelize, async transaction => {
            const topic = await Topic.findByPk(id, { transaction });
            if (!topic) throw failure('缺口主题不存在', 404);
            let values = { updatedBy: userId };
            if (action === 'link-revision') {
                const revision = await Revision.findByPk(revisionId, { transaction });
                if (!revision) throw failure('发布记录不存在', 404);
                if (revision.knowledgeBaseId !== topic.knowledgeBaseId || revision.status !== 'published' || !revision.publishedAt) {
                    throw failure('只能关联同一知识库已成功发布的修订', 409);
                }
                const later = await Signal.count({ where: { topicId: topic.id, createdAt: { [Op.gt]: revision.publishedAt } }, transaction });
                values = { ...values, status: later ? 'open' : 'resolved', resolvedRevisionId: revision.id, resolvedAt: revision.publishedAt };
            } else if (action === 'resolve') {
                values = { ...values, status: 'resolved', resolvedAt: now(), resolvedRevisionId: null };
            } else if (action === 'ignore' || action === 'reopen') {
                values.status = action === 'ignore' ? 'ignored' : 'open';
            } else throw failure('缺口操作无效', 400);
            await topic.update(values, { transaction });
            return topicDto(topic);
        });
    }

    return { list, start, change, waitForRun: () => running };
}

let service;
function getKnowledgeGapService() {
    if (!service) service = createKnowledgeGapService();
    return service;
}

function scheduleKnowledgeGaps({ cron, env = process.env, getService = getKnowledgeGapService, logger = console }) {
    if (!gapEnabled(env)) return null;
    return cron.schedule('0 3 * * *', () => {
        try { getService().start(); }
        catch (error) { logger.error('[Knowledge Gap] Scheduled run failed:', error.message); }
    }, { timezone: 'Asia/Shanghai' });
}

module.exports = { createKnowledgeGapService, getKnowledgeGapService, scheduleKnowledgeGaps, gapEnabled };
