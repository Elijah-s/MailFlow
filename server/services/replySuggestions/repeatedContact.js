'use strict';

const crypto = require('crypto');
const { Op, fn, col, where } = require('sequelize');
const addressparser = require('nodemailer/lib/addressparser');
const { stripHtml, stripQuotedThread } = require('../../utils/translationText');
const { INBOX_FOLDERS } = require('../../utils/inScope');
const { isHandledByReplyProcess } = require('../../utils/replyProcessing');
const { extractMessageIds } = require('../emailThreadService');
const { acquireTransactionAdvisoryLock } = require('../dbLocks');
const { ACTIVE_STATUSES, DELAY_MS } = require('./config');
const DAY_MS = 86400000;

function customerKey(value) {
    return String(addressparser(String(value || ''), { flatten: true })[0]?.address || '').trim().toLowerCase();
}

function bodyText(email) {
    const text = email.htmlBody ? stripHtml(String(email.htmlBody).replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, '')) : String(email.body || '');
    return stripQuotedThread(text).split('\n').filter(line => !/^\s*>/.test(line)).join('\n').trim();
}

function hasReadableContent(email) {
    return Boolean(bodyText(email) || subjectRoot(email?.subject));
}

function bodyHash(email) {
    const normalizedBody = bodyText(email).normalize('NFKC').replace(/\s+/g, ' ').trim();
    const content = normalizedBody || `subject:${subjectRoot(email?.subject).normalize('NFKC').replace(/\s+/g, ' ').trim()}`;
    return crypto.createHash('sha256').update(content).digest('hex');
}

function subjectRoot(subject) {
    return String(subject || '').replace(/^(\s*(re|fw|fwd|回复|答复|转发)\s*[:：]\s*)+/i, '').trim().toLowerCase();
}

function sameThread(left, right) {
    if (String(left.accountId) !== String(right.accountId) || customerKey(left.from) !== customerKey(right.from)) return false;
    if (left.replyTo === right.id || right.replyTo === left.id) return true;
    const leftIds = new Set(extractMessageIds(left.messageId, left.rfcInReplyTo, left.rfcReferences));
    const rightIds = extractMessageIds(right.messageId, right.rfcInReplyTo, right.rfcReferences);
    if (rightIds.some(id => leftIds.has(id))) return true;
    // If both emails carry explicit RFC parent thread headers with zero overlap, they belong to distinct threads even with identical subjects.
    const leftThreadRefs = extractMessageIds(left.rfcInReplyTo, left.rfcReferences);
    const rightThreadRefs = extractMessageIds(right.rfcInReplyTo, right.rfcReferences);
    if (leftThreadRefs.length > 0 && rightThreadRefs.length > 0) return false;
    const root = subjectRoot(left.subject);
    return Boolean(root) && root === subjectRoot(right.subject);
}

function outgoingThreadTier(outgoing, threadEmails) {
    if (!outgoing || !threadEmails?.length) return 3;
    const threadIds = new Set(threadEmails.map(item => String(item.id)));
    if (outgoing.replyTo != null && threadIds.has(String(outgoing.replyTo))) return 1;
    const threadMsgIds = new Set(threadEmails.flatMap(item => extractMessageIds(item.messageId, item.rfcInReplyTo, item.rfcReferences)));
    if (extractMessageIds(outgoing.messageId, outgoing.rfcInReplyTo, outgoing.rfcReferences).some(id => threadMsgIds.has(id))) return 1;
    const outRoot = subjectRoot(outgoing.subject);
    if (outRoot && threadEmails.some(item => subjectRoot(item.subject) === outRoot)) return 2;
    return 3;
}

function sameThreadForDuplicate(left, right) {
    if (sameThread(left, right)) return true;
    // Two blank-subject mails can only be deduplicated when they have identical body hashes (never merged across different bodies).
    return !subjectRoot(left?.subject) && !subjectRoot(right?.subject);
}

function isManualSuggestionRow(row) {
    return Boolean(row?.caseDetail?.manual === true || (row?.notBefore != null && new Date(row.notBefore).getTime() === 0));
}

function compareEmails(left, right) {
    return new Date(left.receivedAt) - new Date(right.receivedAt) || Number(left.id) - Number(right.id);
}

function eligibleEmail(email) {
    return email?.direction === 'incoming' && INBOX_FOLDERS.includes(email.folder)
        && email.spamAnalysisResult?.isLegitimate !== false;
}

function pendingNotBefore(email, now) {
    const receivedAt = new Date(email?.receivedAt).getTime();
    // A mail timestamped in the future is treated as arriving now.
    const arrival = Number.isFinite(receivedAt) ? Math.min(receivedAt, now.getTime()) : now.getTime();
    return new Date(arrival + DELAY_MS);
}

function pendingValues(email, now, { immediate = false } = {}) {
    return { emailId: email.id, accountId: email.accountId, customerKey: customerKey(email.from), bodyHash: bodyHash(email),
        status: 'pending', attempts: 0, relatedEmailIds: [], notBefore: immediate ? new Date(0) : pendingNotBefore(email, now),
        ...(immediate ? { caseDetail: { manual: true } } : {}) };
}

async function withCustomerLock(models, accountId, key, action) {
    return models.sequelize.transaction(async transaction => {
        // Account first: serialize budget admission and order writes with mailbox removal.
        const account = await models.MailAccount.findByPk(accountId, { transaction, lock: transaction.LOCK.UPDATE });
        await acquireTransactionAdvisoryLock(models.sequelize, `reply-suggestion:${accountId}:${key}`, transaction);
        return action(transaction, account);
    });
}

function customerCondition(key) {
    return where(fn('lower', fn('btrim', fn('regexp_replace', col('from'), '^.*<([^>]+)>.*$', '\\1'))), key);
}

const OUTGOING_CONTEXT_ATTRIBUTES = ['id', 'to', 'subject', 'replyTo', 'messageId', 'rfcInReplyTo', 'rfcReferences', 'sentAt', 'receivedAt', 'body', 'htmlBody'];
const SUGGESTION_CONTEXT_ATTRIBUTES = [
    'id',
    'emailId',
    'status',
    'skipReason',
    'mergedIntoId',
    'notBefore',
    'createdAt',
    'predictedCategory',
    'caseDetail',
];
const INBOUND_CONTEXT_ATTRIBUTES = [
    'id',
    'accountId',
    'direction',
    'folder',
    'from',
    'subject',
    'body',
    'htmlBody',
    'receivedAt',
    'status',
    'isReplied',
    'handlingStatus',
    'replyTo',
    'messageId',
    'rfcInReplyTo',
    'rfcReferences',
    'spamAnalysisResult',
];

async function loadCustomerContext(models, row, now, transaction) {
    const since = days => new Date(now.getTime() - days * DAY_MS);
    const [outgoing, suggestions] = await Promise.all([
        models.Email.findAll({
            attributes: OUTGOING_CONTEXT_ATTRIBUTES,
            where: {
                accountId: row.accountId,
                direction: 'outgoing',
                receivedAt: { [Op.gte]: since(30), [Op.lte]: now },
                to: { [Op.iLike]: `%${row.customerKey.replace(/[\\%_]/g, '\\$&')}%` },
            },
            order: [['receivedAt', 'DESC'], ['id', 'DESC']],
            limit: 20,
            transaction,
        }),
        models.ReplySuggestion.findAll({
            attributes: SUGGESTION_CONTEXT_ATTRIBUTES,
            where: {
                accountId: row.accountId,
                customerKey: row.customerKey,
                [Op.or]: [{ createdAt: { [Op.gte]: since(14) } }, { status: { [Op.in]: ACTIVE_STATUSES } }],
            },
            order: [['createdAt', 'ASC'], ['id', 'ASC']],
            transaction,
        }),
    ]);
    const inbound = await models.Email.findAll({
        attributes: INBOUND_CONTEXT_ATTRIBUTES,
        where: {
            accountId: row.accountId,
            direction: 'incoming',
            receivedAt: { [Op.lte]: now },
            [Op.and]: [customerCondition(row.customerKey)],
            [Op.or]: [{ receivedAt: { [Op.gte]: since(14) } }, { id: { [Op.in]: suggestions.map(item => item.emailId) } }],
        },
        order: [['receivedAt', 'ASC'], ['id', 'ASC']],
        transaction,
    });
    const customerOutgoing = outgoing.filter(email => addressparser(email.to, { flatten: true })
        .some(recipient => customerKey(recipient.address) === row.customerKey));
    const priorReplies = customerOutgoing.slice(0, 3);
    return { inbound, suggestions, priorReplies, customerOutgoing, contactWindowStart: since(14),
        contactCount: inbound.filter(email => new Date(email.receivedAt) >= since(14)).length,
        // Child 3 must supply an explicit persisted provenance marker; never infer from a user name/role.
        previousAutoReply: priorReplies[0]?.replySource === 'ai_auto_send',
        unreplied: inbound.filter(email => eligibleEmail(email) && hasReadableContent(email) && !isHandledByReplyProcess(email)
            && email.status !== 'resolved' && new Date(email.receivedAt) >= since(7)) };
}

async function prepareRepeatedContact({ models, row, email, now, transaction, context }) {
    const state = context || await loadCustomerContext(models, row, now, transaction);
    const { suggestions } = state;
    const rowsByEmail = new Map();
    for (const item of suggestions) {
        if (item.status !== 'superseded') rowsByEmail.set(String(item.emailId), item);
    }
    rowsByEmail.set(String(row.emailId), row);
    const isManualRow = isManualSuggestionRow(row);
    // Deduplicate in received order within the same thread (or identical blank-subject bodies), never cancelling manual rows.
    const canonical = [];
    for (const candidate of state.inbound.filter(eligibleEmail).sort(compareEmails)) {
        let candidateRow = rowsByEmail.get(String(candidate.id));
        if (candidateRow?.status === 'skipped' && candidateRow.skipReason === 'duplicate') continue;
        const hash = bodyHash(candidate);
        const original = canonical.find(entry => entry.hash === hash
            && sameThreadForDuplicate(entry.email, candidate)
            && new Date(candidate.receivedAt) - new Date(entry.email.receivedAt) <= DAY_MS
            && ['pending', 'running', 'ready', 'merged'].includes(rowsByEmail.get(String(entry.email.id))?.status));
        if (original) {
            if ((isManualRow && String(candidate.id) === String(row.emailId)) || isManualSuggestionRow(candidateRow)) {
                canonical.push({ email: candidate, hash });
                continue;
            }
            if (!candidateRow) {
                candidateRow = await models.ReplySuggestion.create(pendingValues(candidate, now), { transaction });
                rowsByEmail.set(String(candidate.id), candidateRow);
            }
            await candidateRow.update({ generationCheckpoint:null, status: 'skipped', skipReason: 'duplicate',
                mergedIntoId: rowsByEmail.get(String(original.email.id)).id }, { transaction });
        } else {
            canonical.push({ email: candidate, hash });
        }
    }
    if (row.status === 'skipped') return { done: true };
    const uniqueIds = new Set(canonical.map(entry => String(entry.email.id)));
    // Only consolidate unreplied emails proven to belong to the same thread so unrelated or blank-subject topics are never merged.
    const sameThreadUnreplied = state.unreplied
        .filter(item => uniqueIds.has(String(item.id)) && (String(item.id) === String(email.id) || sameThread(item, email)))
        .sort(compareEmails);
    const relatedEmails = isManualRow
        ? sameThreadUnreplied.filter(item => compareEmails(item, email) <= 0)
        : sameThreadUnreplied;
    const inBatch = relatedEmails.some(item => String(item.id) === String(row.emailId));
    const batchEmails = inBatch ? relatedEmails : [email];
    const latest = !isManualRow && inBatch ? relatedEmails.at(-1) : undefined;
    let waiting = false;
    if (latest) {
        let target = rowsByEmail.get(String(latest.id));
        if (!target) {
            target = await models.ReplySuggestion.create(pendingValues(latest, now), { transaction });
            rowsByEmail.set(String(latest.id), target);
        }
        // A follow-up mail extends the settle window; manually triggered immediate rows stay locked to their target email.
        if (target.status === 'pending') {
            const deadline = pendingNotBefore(latest, now);
            const existing = new Date(target.notBefore || 0).getTime();
            const isImmediateSelf = String(target.id) === String(row.id) && isManualSuggestionRow(target);
            if (!isImmediateSelf && deadline.getTime() > existing) {
                await target.update({ notBefore: deadline }, { transaction });
                waiting = deadline.getTime() > now.getTime();
            }
        }
        for (const previous of relatedEmails) {
            const priorRow = rowsByEmail.get(String(previous.id));
            if (priorRow && ACTIVE_STATUSES.includes(priorRow.status) && String(priorRow.id) !== String(target.id) && !isManualSuggestionRow(priorRow)) {
                await priorRow.update({ generationCheckpoint:null, status: 'merged', mergedIntoId: target.id }, { transaction });
            }
        }
        if (String(target.id) !== String(row.id)) return { done: true };
    }
    // Prioritize outgoing replies strictly by thread link (replyTo/RFC headers > subject > other), excluding replies sent after the target email.
    const outgoingPool = Array.isArray(state.customerOutgoing) ? state.customerOutgoing : state.priorReplies || [];
    const targetReceivedAt = new Date(email?.receivedAt).getTime();
    const eligibleOutgoing = Number.isFinite(targetReceivedAt)
        ? outgoingPool.filter(item => {
            const rawTime = item.sentAt || item.receivedAt;
            const sentAt = rawTime ? new Date(rawTime).getTime() : NaN;
            return Number.isFinite(sentAt) && sentAt < targetReceivedAt;
        })
        : [];
    const threadEmails = [email, ...batchEmails];
    const priorReplies = [...eligibleOutgoing]
        .sort((left, right) => {
            const tierDiff = outgoingThreadTier(left, threadEmails) - outgoingThreadTier(right, threadEmails);
            if (tierDiff !== 0) return tierDiff;
            return new Date(right.sentAt || right.receivedAt) - new Date(left.sentAt || left.receivedAt) || Number(right.id) - Number(left.id);
        })
        .slice(0, 3);
    // Thread replacement also covers answered/closed messages outside the unreplied batch.
    for (const older of state.inbound.filter(item => compareEmails(item, email) < 0 && sameThread(item, email))) {
        const priorRow = rowsByEmail.get(String(older.id));
        if (priorRow && ACTIVE_STATUSES.includes(priorRow.status) && String(priorRow.id) !== String(row.id)) {
            await priorRow.update({ generationCheckpoint:null, status: 'superseded' }, { transaction });
        }
    }
    if (waiting) return { ...state, priorReplies, relatedEmails: batchEmails, done: true };
    const batchIds = batchEmails.map(item => item.id);
    const recordedBatch = Array.isArray(row.relatedEmailIds) && row.relatedEmailIds.length > 0;
    let relatedEmailIds = batchIds;
    if (recordedBatch && row.status === 'running') {
        relatedEmailIds = [...new Set([...row.relatedEmailIds, ...batchIds])];
    } else if (recordedBatch && !inBatch) {
        relatedEmailIds = row.relatedEmailIds;
    }
    await row.update({ relatedEmailIds, contactCount: state.contactCount,
        previousAutoReply: state.previousAutoReply }, { transaction });
    return { ...state, priorReplies, relatedEmails: batchEmails, done: false };
}

function applyEscalation(result, context) {
    const values = { ...result, previousAutoReply: context.previousAutoReply };
    const repeated = context.contactCount >= 2 && context.suggestions.some(row =>
        new Date(row.createdAt) >= context.contactWindowStart
        && ['ready', 'merged', 'superseded'].includes(row.status) && row.predictedCategory === result.predictedCategory);
    if (repeated) {
        values.riskLevel = context.contactCount >= 3 || result.riskLevel === 'high' ? 'high' : 'medium';
        values.riskReason = 'repeated_unresolved';
    } else if (context.previousAutoReply && result.riskLevel === 'low') {
        values.riskLevel = 'medium';
        values.riskReason = 'previous_auto_reply';
    }
    return values;
}

module.exports = { customerKey, bodyText, hasReadableContent, bodyHash, sameThread, eligibleEmail,
    pendingNotBefore, pendingValues, withCustomerLock, loadCustomerContext, prepareRepeatedContact, applyEscalation };
