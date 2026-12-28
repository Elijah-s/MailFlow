'use strict';

const { Op } = require('sequelize');
const { hasPermission, isSuperAdmin } = require('../../middleware/permissions');
const { assertMailAccountOperational } = require('../mailAccountLifecycleService');
const { failure } = require('../knowledgeAdmin/errors');

function createSuggestionService({ models = require('../../models'), enqueueForEmail = (...args) => require('./enqueue').enqueueForEmail(...args),
    enabled = () => require('./config').isEnabled(), now = () => new Date(),
    modelConfigured = () => require('./config').modelConfigured(require('../aiConfigStore').getAiConfig()) } = {}) {
    const { ReplySuggestion, ReplySuggestionSettings, Email, MailAccount, TokenUsageLog } = models;
    function checkUser(user) {
        if (!isSuperAdmin(user) || !hasPermission(user, 'knowledge:chat:use') || !hasPermission(user, 'email:view')) throw failure('权限不足', 403);
    }
    async function loadEmail(id, user) {
        checkUser(user);
        if (!/^[1-9]\d*$/.test(String(id))) throw failure('邮件编号无效', 400);
        const email = await Email.findByPk(id, { include: [{ model: MailAccount, required: false }] });
        if (!email) throw failure('邮件不存在', 404);
        assertMailAccountOperational(email.MailAccount);
        return email;
    }
    async function dto(row) {
        if (!row) return null;
        // Explicit projection excludes generationCheckpoint, executionGeneration and future worker fields.
        const fields = ['emailId','accountId','status','skipReason','relatedEmailIds','contactCount','attempts',
            'notBefore','startedAt','error','createdAt','updatedAt','previousAutoReply','outcome','outcomeAt',
            'insertedBy','insertedAt','rejectReason','finalCategory','riskReason'];
        if (row.status === 'ready') fields.push('issues','coverage','riskLevel','confidence','predictedCategory',
            'chineseAnswer','caseDetail','customerDraft','customerLanguage','intent','references');
        const value = Object.fromEntries(fields.map(key => [key,row[key]]));
        if (row.status !== 'ready') Object.assign(value,{references:[],caseDetail:null,customerDraft:null,chineseAnswer:null});
        let target = row;
        const visited = new Set([String(row.id)]);
        while (target.mergedIntoId) {
            if (visited.has(String(target.mergedIntoId))) throw failure('建议关联异常，请联系管理员', 409);
            visited.add(String(target.mergedIntoId));
            target = await ReplySuggestion.findByPk(target.mergedIntoId, { attributes: ['id', 'emailId', 'accountId', 'customerKey', 'mergedIntoId'] });
            if (!target || Number(target.accountId) !== Number(row.accountId) || target.customerKey !== row.customerKey) throw failure('关联建议已不可用', 409);
        }
        return { ...value, id: String(row.id), mergedIntoId: row.mergedIntoId ? String(row.mergedIntoId) : null, mergedIntoEmailId: row.mergedIntoId ? target.emailId : null };
    }
    async function latest({ emailId, user }) {
        const email = await loadEmail(emailId, user);
        if (!enabled()) return null;
        return dto(await ReplySuggestion.findOne({ where: { emailId: email.id, status: { [Op.ne]: 'superseded' } }, order: [['id', 'DESC']] }));
    }
    async function generate({ emailId, user }) {
        const email = await loadEmail(emailId, user);
        if (!enabled()) throw failure('建议回复未启用', 409);
        const result = await enqueueForEmail(email, { regenerate: true, manual: true });
        if (!result) throw failure('该邮件当前无法生成建议（请确认所属邮箱已开启建议回复且非垃圾邮件）', 409);
        return dto(result);
    }
    async function action({ id, user, action: kind, reason, branchIndex }) {
        checkUser(user);
        if (!/^[1-9]\d*$/.test(String(id))) throw failure('建议编号无效', 400);
        const row = await ReplySuggestion.findByPk(id);
        if (!row) throw failure('建议不存在', 404);
        const email = await loadEmail(row.emailId, user);
        if (kind === 'regenerate') {
            if (!['ready', 'failed'].includes(row.status)) throw failure('当前建议不能重新生成', 409);
            const result = await enqueueForEmail(email, { regenerate: true, manual: true });
            if (!result) throw failure('建议回复未启用', 409);
            return dto(result);
        }
        if (row.status !== 'ready' || row.intent === 'no_reply_needed' || row.outcomeAt) throw failure('当前建议不可操作', 409);
        let values;
        if (kind === 'insert') {
            const detail = row.caseDetail && Number(row.caseDetail.version) === 2 ? row.caseDetail : null;
            const branches = Array.isArray(detail?.conditionalReplies) ? detail.conditionalReplies : [];
            const hasBranchIndex = branchIndex !== undefined && branchIndex !== null;
            if (hasBranchIndex && (!Number.isInteger(branchIndex) || branchIndex < 0 || branchIndex >= branches.length)) {
                throw failure('插入的情况无效', 400);
            }
            if (detail && !hasBranchIndex && !detail.replyZh && branches.length) throw failure('请选择要插入的情况', 400);
            if (detail && (detail.replyZh || hasBranchIndex)) {
                values = { insertedBy: user.id, insertedAt: now(),
                    caseDetail: { ...detail, insertedBranch: hasBranchIndex ? branchIndex : null } };
            } else if (!detail && row.customerDraft) {
                values = { insertedBy: user.id, insertedAt: now() };
            } else {
                throw failure('没有可插入的回复', 409);
            }
        } else if (kind === 'reject') {
            if (!['不准确', '不完整', '语气不合适', '不适用', '其他'].includes(reason)) throw failure('请选择不采用的原因', 400);
            values = { outcome: 'rejected', rejectReason: reason, outcomeAt: now() };
        } else throw failure('操作无效', 400);
        const [changed] = await ReplySuggestion.update(values, { where: { id: row.id, status: 'ready', outcomeAt: null } });
        if (!changed) throw failure('建议状态已改变，请刷新', 409);
        return dto(await ReplySuggestion.findByPk(row.id));
    }
    async function settings() {
        const [accounts, rows] = await Promise.all([
            MailAccount.findAll({ where: { removedAt: null }, attributes: ['id', 'email'], order: [['id', 'ASC']] }), ReplySuggestionSettings.findAll(),
        ]);
        const byAccount = new Map(rows.map(row => [Number(row.accountId), row]));
        return { enabled: enabled(), modelConfigured: modelConfigured(), mailboxes: accounts.map(account => ({ accountId: account.id, name: account.email,
            suggestionsEnabled: byAccount.get(Number(account.id))?.suggestionsEnabled || false, dailyCap: byAccount.get(Number(account.id))?.dailyCap ?? 200 })) };
    }
    async function updateSettings({ accountId, suggestionsEnabled, dailyCap, user }) {
        if (!Number.isInteger(accountId) || accountId <= 0 || typeof suggestionsEnabled !== 'boolean'
            || !Number.isInteger(dailyCap) || dailyCap < 1 || dailyCap > 10000) throw failure('配置内容无效', 400);
        assertMailAccountOperational(await MailAccount.findByPk(accountId));
        await ReplySuggestionSettings.upsert({ accountId, suggestionsEnabled, dailyCap, updatedBy: user.id });
        return { accountId, suggestionsEnabled, dailyCap };
    }
    async function overview(days = 7) {
        if (![7, 30].includes(days)) throw failure('统计天数只能为 7 或 30', 400);
        const since = new Date(now().getTime() - days * 86400000);
        const accounts = await MailAccount.findAll({ where: { removedAt: null }, attributes: ['id', 'email'] });
        const rows = await ReplySuggestion.findAll({ where: { createdAt: { [Op.gte]: since }, accountId: { [Op.in]: accounts.map(account => account.id) } },
            order: [['id', 'DESC']], raw: true });
        const usage = rows.length ? await TokenUsageLog.findAll({ where: { feature: 'reply_suggestion', createdAt: { [Op.gte]: since },
            emailId: { [Op.in]: rows.map(row => row.emailId) } }, raw: true }) : [];
        const usageByEmail = new Map();
        for (const log of usage) usageByEmail.set(Number(log.emailId), (usageByEmail.get(Number(log.emailId)) || 0) + Number(log.totalTokens || 0));
        const groups = new Map();
        const countedUsageEmails = new Set();
        for (const row of rows) {
            const category = row.predictedCategory || '未分类', key = `${row.accountId}:${category}`;
            if (!groups.has(key)) groups.set(key, { accountId: row.accountId, category, suggestions: 0,
                coverage: { full: 0, partial: 0, none: 0 },
                outcomes: { unchanged: 0, edited: 0, rewritten: 0, used: 0, not_used: 0, rejected: 0 },
                agreement: { judged: 0, sameHandlingYes: 0, sameHandlingYesPartial: 0, usable: 0, invented: 0 },
                adoptionEligible: 0, categoryCompared: 0, categoryMatched: 0, totalTokens: 0 });
            const group = groups.get(key);
            // Generation costs remain visible even when a later email supersedes the draft.
            if (!countedUsageEmails.has(row.emailId)) group.totalTokens += usageByEmail.get(Number(row.emailId)) || 0;
            countedUsageEmails.add(row.emailId);
            if (['merged', 'superseded', 'skipped'].includes(row.status)) continue;
            group.suggestions++;
            if (row.coverage) group.coverage[row.coverage]++;
            if (row.status === 'ready' && row.intent !== 'no_reply_needed') {
                group.adoptionEligible++;
                if (row.outcome) group.outcomes[row.outcome]++;
                if (row.finalCategory && row.predictedCategory) { group.categoryCompared++; if (row.finalCategory === row.predictedCategory) group.categoryMatched++; }
            }
            const judgement = row.shadowJudgement;
            if (judgement && ['yes', 'partial', 'no'].includes(judgement.sameHandling)) {
                group.agreement.judged++;
                if (judgement.sameHandling === 'yes') group.agreement.sameHandlingYes++;
                if (judgement.sameHandling === 'yes' || judgement.sameHandling === 'partial') group.agreement.sameHandlingYesPartial++;
                if (judgement.usableWithSmallEdits === true) group.agreement.usable++;
                if (judgement.inventedFacts === true) group.agreement.invented++;
            }
        }
        return { days, since, groups: [...groups.values()].filter(group => group.suggestions || group.totalTokens) };
    }
    return { latest, generate, action, settings, updateSettings, overview };
}

module.exports = { createSuggestionService };
