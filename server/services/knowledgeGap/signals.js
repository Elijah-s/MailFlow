'use strict';

const { Op } = require('sequelize');
const { failure } = require('../knowledgeAdmin/errors');
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function lowScoreThreshold(value = process.env.GAP_LOW_SCORE ?? '0.35') {
    const score = Number(value);
    if (String(value).trim() === '' || !Number.isFinite(score) || score < 0 || score > 1) {
        throw failure('GAP_LOW_SCORE 必须是 0 到 1 之间的数字', 500);
    }
    return score;
}

function signalsForMessage(message, knowledgeBaseIds, threshold, since) {
    const questions = message.mode === 'question' ? [{ question: String(message.question || '').trim(), sourceId: String(message.id) }]
        : (Array.isArray(message.issues) ? message.issues.map((question, index) => ({ question,
            sourceId: `${message.id}:${index + 1}` })).filter(item => typeof item.question === 'string') : []);
    if (!questions.length || !knowledgeBaseIds.length) return [];
    const references = (Array.isArray(message.references) ? message.references : [])
        .filter(reference => Number.isFinite(reference.score)).sort((a, b) => b.score - a.score);
    const best = references[0];
    const bestKb = best?.knowledgeBaseId || best?.images?.[0]?.kb;
    const knowledgeBaseId = knowledgeBaseIds.includes(bestKb) ? bestKb : knowledgeBaseIds[0];
    // Older answers predate topScore; their stored reference scores remain authoritative.
    const topScore = Number.isFinite(message.topScore) ? message.topScore : best?.score;
    const events = [];
    if (message.noMatch) events.push(['no_match', message.createdAt]);
    if (!message.noMatch && Number.isFinite(topScore) && topScore < threshold) events.push(['low_score', message.createdAt]);
    if (message.feedback === 'down') events.push(['feedback', message.updatedAt]);
    return events.filter(([, at]) => new Date(at) >= since).flatMap(([source, createdAt]) => questions
        .filter(item => item.question.trim()).map(item => ({ knowledgeBaseId, source, sourceId: item.sourceId,
            question: item.question.trim(), createdAt })));
}

function createSignalCollector({ models = require('../../models'), threshold = lowScoreThreshold() } = {}) {
    const { KnowledgeQaMessage, KnowledgeMailboxSource, KnowledgeGapSignal, MailAccount, ReplySuggestion } = models;
    return async function collect({ now = new Date() } = {}) {
        const since = new Date(now.getTime() - WINDOW_MS);
        const [sources, accounts, messages, suggestions] = await Promise.all([
            KnowledgeMailboxSource.findAll({ where: { enabled: true } }),
            MailAccount.findAll({ where: { removedAt: null }, attributes: ['id'] }),
            KnowledgeQaMessage.findAll({ where: { status: 'completed', [Op.or]: [
                { createdAt: { [Op.gte]: since } }, { feedback: 'down', updatedAt: { [Op.gte]: since } },
            ] }, attributes: ['id', 'accountId', 'mode', 'question', 'issues', 'references', 'topScore', 'noMatch', 'feedback', 'createdAt', 'updatedAt'] }),
            // Collect full-miss (`none`) suggestions plus mixed/partial suggestions that recorded specific missing-knowledge questions.
            ReplySuggestion.findAll({ where: { status: 'ready', coverage: { [Op.in]: ['none', 'partial'] }, intent: 'needs_reply',
                createdAt: { [Op.gte]: since } }, attributes: ['id', 'accountId', 'coverage', 'issues', 'references', 'caseDetail', 'createdAt'] }),
        ]);
        const active = new Set(accounts.map(account => String(account.id)));
        const bindings = new Map(sources.filter(source => active.has(String(source.accountId)))
            .map(source => [String(source.accountId), source.knowledgeBaseIds]));
        const candidates = [];
        const lookupSources = new Set();
        const lookupSourceIds = new Set();

        for (const message of messages) {
            const ids = bindings.get(String(message.accountId));
            if (!Array.isArray(ids)) continue;
            const legacySourceId = message.mode !== 'question' ? String(message.id) : null;
            for (const values of signalsForMessage(message, ids, threshold, since)) {
                lookupSources.add(values.source);
                lookupSourceIds.add(values.sourceId);
                if (legacySourceId) lookupSourceIds.add(legacySourceId);
                candidates.push({ values, legacySourceId });
            }
        }
        for (const suggestion of suggestions) {
            const ids = bindings.get(String(suggestion.accountId));
            if (!Array.isArray(ids)) continue;
            const detail = suggestion.caseDetail;
            const explicitMissing = Array.isArray(detail?.missingKnowledgeQuestions)
                ? detail.missingKnowledgeQuestions.map(q => String(q || '').trim()).filter(Boolean)
                : [];
            const hasResolutions = Array.isArray(detail?.questionResolutions) && detail.questionResolutions.length > 0;
            let gapIssues;
            let scopedRefs = suggestion.references;
            if (explicitMissing.length) {
                gapIssues = explicitMissing;
                // Do not let another answered question's references assign a missing question to the wrong KB.
                const missingIds = new Set(
                    (detail.questionResolutions || [])
                        .filter(item => item.status === 'missing_knowledge' && item.id)
                        .map(item => item.id),
                );
                scopedRefs = Array.isArray(suggestion.references)
                    ? suggestion.references.filter(ref => Array.isArray(ref.matchedQuestionIds) && ref.matchedQuestionIds.some(id => missingIds.has(id)))
                    : [];
            } else if ((suggestion.coverage === 'none' || suggestion.coverage === undefined) && !hasResolutions && detail?.version !== 2 && !detail?.analysisIncomplete) {
                gapIssues = suggestion.issues;
            } else {
                continue;
            }
            for (const values of signalsForMessage({ id: suggestion.id, mode: 'analyze', noMatch: true,
                issues: gapIssues, references: scopedRefs, createdAt: suggestion.createdAt }, ids, threshold, since)) {
                values.source = 'suggestion';
                lookupSources.add(values.source);
                lookupSourceIds.add(values.sourceId);
                candidates.push({ values, legacySourceId: null });
            }
        }

        if (candidates.length === 0) return 0;

        const existingRows = await KnowledgeGapSignal.findAll({
            where: {
                source: { [Op.in]: [...lookupSources] },
                sourceId: { [Op.in]: [...lookupSourceIds] },
            },
            attributes: ['source', 'sourceId'],
        });
        const existingKeys = new Set(existingRows.map(row => `${row.source}\0${row.sourceId}`));
        const seenInsertKeys = new Set();
        const toInsert = [];

        for (const { values, legacySourceId } of candidates) {
            // Existing joined signals retain their topic/count history; do not count them again as split issues.
            if (legacySourceId && existingKeys.has(`${values.source}\0${legacySourceId}`)) continue;
            const key = `${values.source}\0${values.sourceId}`;
            if (existingKeys.has(key) || seenInsertKeys.has(key)) continue;
            seenInsertKeys.add(key);
            toInsert.push(values);
        }

        if (toInsert.length === 0) return 0;

        if (typeof KnowledgeGapSignal.bulkCreate === 'function') {
            let inserted = 0;
            const BATCH_SIZE = 500;
            for (let offset = 0; offset < toInsert.length; offset += BATCH_SIZE) {
                const chunk = toInsert.slice(offset, offset + BATCH_SIZE);
                const createdRows = await KnowledgeGapSignal.bulkCreate(chunk, { ignoreDuplicates: true });
                if (Array.isArray(createdRows)) {
                    const hasIds = createdRows.some(row => row && row.id != null);
                    inserted += hasIds
                        ? createdRows.filter(row => row && row.id != null).length
                        : createdRows.length;
                } else {
                    inserted += chunk.length;
                }
            }
            return inserted;
        }

        let inserted = 0;
        for (const values of toInsert) {
            const [, created] = await KnowledgeGapSignal.findOrCreate({
                where: { source: values.source, sourceId: values.sourceId }, defaults: values,
            });
            if (created) inserted += 1;
        }
        return inserted;
    };
}

module.exports = { createSignalCollector, lowScoreThreshold, WINDOW_MS };
