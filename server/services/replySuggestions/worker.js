'use strict';

const { Op } = require('sequelize');
const { isEnabled, POLL_MS, STALE_MS, MAX_ATTEMPTS } = require('./config');
const { hasReadableContent, eligibleEmail, withCustomerLock, prepareRepeatedContact, applyEscalation } = require('./repeatedContact');
const { isHandledByReplyProcess } = require('../../utils/replyProcessing');
const { inputIdentity } = require('./checkpoint');
const { classifyError } = require('../../utils/errorKind');

function skipReason(email, account, settings, enabled) {
    if (!enabled || !account || account.removedAt || !account.isActive || !settings?.suggestionsEnabled) return 'disabled';
    if (!email || !eligibleEmail(email)) return 'spam';
    if (/(?:^|[<\s])(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|bounce)[^@]*@/i.test(email.from)) return 'automated_sender';
    if (!hasReadableContent(email)) return 'empty';
    if (isHandledByReplyProcess(email) || email.status === 'resolved') return 'handled';
    return null;
}

function dayStart(now) {
    const offset = 8 * 60 * 60 * 1000;
    return new Date(Math.floor((now.getTime() + offset) / 86400000) * 86400000 - offset);
}

function retryable(error) {
    if (error.retryable === false) return false;
    return error.retryable === true || ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'].includes(error.code)
        || [408, 429, 500, 502, 503, 504].includes(error.status || error.statusCode);
}

function createWorker({ models = require('../../models'), pipeline = input => require('./pipeline').run(input),
    enabled = isEnabled, now = () => new Date(), logger = console,
    setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
    const { ReplySuggestion: Suggestion, ReplySuggestionSettings: Settings, Email } = models;
    let timer = null;
    let running = null;
    let stopping = false;

    async function recover() {
        const stale = { status: 'running', updatedAt: { [Op.lt]: new Date(now().getTime() - STALE_MS) } };
        await Suggestion.update({ status: 'failed', generationCheckpoint:null, error: '建议生成多次中断，请重新生成' }, {
            where: { ...stale, attempts: { [Op.gte]: MAX_ATTEMPTS } },
        });
        return Suggestion.update({ status: 'pending', error: '上次任务中断，正在重新准备建议', notBefore: now() }, {
            where: { ...stale, attempts: { [Op.lt]: MAX_ATTEMPTS } },
        });
    }

    async function claim(candidate) {
        return withCustomerLock(models, candidate.accountId, candidate.customerKey, async (transaction, account) => {
            const row = await Suggestion.findOne({ where: { id: candidate.id, status: 'pending', notBefore: { [Op.lte]: now() } },
                transaction, lock: transaction.LOCK.UPDATE, skipLocked: true });
            if (!row) return null;
            const busy = await Suggestion.findOne({ where: { accountId: row.accountId, customerKey: row.customerKey, status: 'running' }, transaction });
            if (busy) return null;
            const [email, settings] = await Promise.all([
                Email.findByPk(row.emailId, { transaction }), Settings.findByPk(row.accountId, { transaction }),
            ]);
            const reason = skipReason(email, account, settings, enabled());
            if (reason) { await row.update({ status: 'skipped', generationCheckpoint:null, skipReason: reason }, { transaction }); return null; }
            const context = await prepareRepeatedContact({ models, row, email, now: now(), transaction });
            if (context.done) return null;
            // Pending work does not consume today's budget; a retry uses its existing reservation.
            if (!row.startedAt) {
                const used = await Suggestion.count({ where: { accountId: row.accountId,
                    startedAt: { [Op.gte]: dayStart(now()) }, id: { [Op.ne]: row.id } }, transaction });
                if (used >= settings.dailyCap) {
                    await row.update({ status: 'skipped', generationCheckpoint:null, skipReason: 'cap' }, { transaction });
                    return null;
                }
            }
            const generation = (row.executionGeneration || 0) + 1;
            await row.update({ status: 'running', executionGeneration:generation, attempts: row.attempts + 1, startedAt: row.startedAt || now(), error: null }, { transaction });
            return { row, email, account, context, generation, attempt: row.attempts };
        });
    }

    async function finish(work, result, error) {
        return withCustomerLock(models, work.row.accountId, work.row.customerKey, async (transaction, account) => {
            const row = await Suggestion.findByPk(work.row.id, { transaction, lock: transaction.LOCK.UPDATE });
            // Recovery/regeneration may have replaced this execution while the provider was running.
            if (!row || row.status !== 'running' || row.attempts !== work.attempt || row.executionGeneration !== work.generation) return;
            const [email, settings] = await Promise.all([
                Email.findByPk(row.emailId, { transaction }), Settings.findByPk(row.accountId, { transaction }),
            ]);
            const reason = skipReason(email, account, settings, enabled());
            if (reason) { await row.update({ status: 'skipped', generationCheckpoint:null, skipReason: reason }, { transaction }); return; }
            const context = await prepareRepeatedContact({ models, row, email, now: now(), transaction });
            if (context.done) return;
            if (!error && row.generationCheckpoint) {
                const source = await models.KnowledgeMailboxSource.findOne({where:{accountId:row.accountId},transaction});
                if (!source?.enabled || !source.knowledgeBaseIds?.length || row.generationCheckpoint.fingerprint !== inputIdentity(email,context.relatedEmails,context.priorReplies,source)) {
                    await row.update({generationCheckpoint:null,status:row.attempts < MAX_ATTEMPTS ? 'pending':'failed',
                        notBefore:now(),error:'来信或知识库已变更，请重新生成'}, {transaction});
                    return;
                }
                if (email.disputeInfo) result = {...result,riskLevel:'high'};
            }
            if (!error) {
                await row.update({ generationCheckpoint:null, ...applyEscalation(result, context), status: 'ready', error: null }, { transaction });
                return;
            }
            const deferred = error.deferred === true;
            const retry = deferred || (retryable(error) && row.attempts < MAX_ATTEMPTS);
            const attempt = row.attempts;
            const { kind, status } = classifyError(error);
            await row.update({ status: retry ? 'pending' : 'failed', ...(!retry ? {generationCheckpoint:null} : {}),
                ...(deferred ? { attempts: row.attempts - 1 } : {}),
                ...(row.caseDetail ? { caseDetail: { ...row.caseDetail, failureKind: kind } } : {}),
                notBefore: new Date(now().getTime() + POLL_MS * Math.max(1, row.attempts)),
                error: deferred ? 'AI 服务繁忙，稍后继续准备建议' : retry ? '生成暂时失败，正在重试' : '建议生成失败，请稍后重新生成' }, { transaction });
            logger.error(`[ReplySuggestions] row=${row.id} failed kind=${kind} status=${status ?? '-'} attempt=${attempt} retry=${retry}`);
        });
    }

    async function tick() {
        if (!enabled()) return;
        await recover();
        const candidates = await Suggestion.findAll({ where: { status: 'pending', notBefore: { [Op.lte]: now() } },
            order: [['notBefore', 'ASC'], ['id', 'ASC']], limit: 20 });
        for (const candidate of candidates) {
            if (stopping) break;
            const work = await claim(candidate);
            if (!work) continue;
            let result;
            let error;
            try {
                const saveCheckpoint = async generationCheckpoint => {
                    const [owned] = await Suggestion.update({generationCheckpoint}, {where:{id:work.row.id,
                        status:'running', executionGeneration:work.generation, attempts:work.attempt}});
                    if (!owned) throw Object.assign(new Error('Suggestion execution replaced'),{retryable:false});
                };
                result = await pipeline({checkpoint:work.row.generationCheckpoint, saveCheckpoint, email: work.email, account: work.account,
                    relatedEmails: work.context.relatedEmails, priorReplies: work.context.priorReplies,
                    contactCount: work.context.contactCount, previousAutoReply: work.context.previousAutoReply });
            } catch (failure) {
                error = failure;
            }
            await finish(work, result, error);
        }
    }

    function runOnce() {
        if (!running) running = tick().finally(() => { running = null; });
        return running;
    }

    function start() {
        if (timer) return;
        stopping = false;
        const run = () => { runOnce().catch(error => logger.error('[Reply Suggestions] Worker failed:', error.code || error.name)); };
        timer = setIntervalFn(run, POLL_MS);
        timer.unref?.();
        run();
    }

    async function stop() {
        stopping = true;
        if (timer) clearIntervalFn(timer);
        timer = null;
        await running;
    }

    return { start, stop, runOnce, recover, claim, finish };
}

let instance;
module.exports = { createWorker, skipReason, dayStart, retryable,
    start: () => { instance ||= createWorker(); instance.start(); },
    stop: () => instance?.stop(),
    triggerSoon: () => { if (instance) setImmediate(() => { instance.runOnce().catch(() => {}); }); } };
