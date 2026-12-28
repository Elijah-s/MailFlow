'use strict';

const { diffChars } = require('diff');
const { Op } = require('sequelize');
const { stripHtml } = require('../../utils/translationText');
const { failure } = require('../knowledgeAdmin/errors');

function comparable(text) { return stripHtml(String(text || '')).replace(/\s+/g, ' ').trim(); }
function compareReply(draft, sent) {
    const left = comparable(draft), right = comparable(sent);
    const changed = diffChars(left, right).reduce((sum, part) => sum + (part.added || part.removed ? part.count : 0), 0);
    const similarity = Math.max(0, 1 - changed / Math.max(left.length, right.length, 1));
    return { outcome: similarity >= 0.95 ? 'unchanged' : similarity >= 0.5 ? 'edited' : 'rewritten', outcomeSimilarity: similarity };
}
function eligible(row) { return row?.status === 'ready' && row.intent !== 'no_reply_needed'; }

function createOutcomeService({ models = require('../../models') } = {}) {
    const { ReplySuggestion, EmailTicket } = models;
    async function validateForReply({ email, id }) {
        if (id === undefined || id === null) return null;
        if (!/^[1-9]\d*$/.test(String(id))) throw failure('建议编号无效', 400);
        const row = await ReplySuggestion.findByPk(id);
        if (!row || Number(row.emailId) !== Number(email.id) || Number(row.accountId) !== Number(email.accountId)) throw failure('建议不属于这封邮件', 400);
        return row;
    }
    async function recordReply({ email, suggestion, content, userId }) {
        const row = suggestion || await ReplySuggestion.findOne({ where: { emailId: email.id, status: 'ready' }, order: [['id', 'DESC']] });
        if (!eligible(row) || row.outcomeAt) return;
        const ticket = await EmailTicket.findOne({ where: { emailId: email.id }, order: [['updatedAt', 'DESC']] });
        const inserted = Boolean(suggestion && row.insertedAt && Number(row.insertedBy) === Number(userId));
        const v2 = Boolean(row.caseDetail && Number(row.caseDetail.version) === 2);
        const outcome = v2 ? (inserted ? { outcome: 'used', outcomeSimilarity: null } : { outcome: 'not_used', outcomeSimilarity: null })
            : inserted && row.customerDraft ? compareReply(row.customerDraft, content) : { outcome: 'not_used', outcomeSimilarity: null };
        await ReplySuggestion.update({ ...outcome,
            outcomeAt: new Date(), finalCategory: ticket?.category || email.category || null },
        { where: { id: row.id, status: 'ready', outcomeAt: null } });
    }
    async function recordClose({ emailId, category }) {
        await ReplySuggestion.update({ finalCategory: category || null }, { where: { emailId, status: { [Op.notIn]: ['merged', 'superseded'] }, skipReason: { [Op.is]: null } } });
    }
    return { validateForReply, recordReply, recordClose };
}

module.exports = { createOutcomeService, compareReply,  };
