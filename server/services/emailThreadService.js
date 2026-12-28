const { Op } = require('sequelize');
const { Email, MailAccount, User } = require('../models');
const { findOperationalEmailByPk } = require('./mailAccountLifecycleService');

const THREAD_QUERY_ATTRIBUTES = Object.freeze([
    'id',
    'accountId',
    'replyTo',
    'messageId',
    'rfcInReplyTo',
    'rfcReferences',
    'direction',
    'receivedAt',
    'updatedAt',
    'from',
    'fromName',
    'to',
    'subject',
    'body',
    'htmlBody',
    'preview',
]);
const MAX_THREAD_REFERENCE_TERMS = 20;
const MAX_THREAD_EXACT_REFERENCE_TERMS = 200;
const MAX_THREAD_REPLY_TARGET_TERMS = 200;
const MAX_THREAD_EXPANSION_ROUNDS = 2;
const DEFAULT_MAX_EMAILS_PER_THREAD = 50;
const DEFAULT_MAX_TOTAL_EMAILS = 5000;
const DEFAULT_QUERY_BUDGET_MS = 5000;

function extractMessageIds(...values) {
    return Array.from(new Set(values
        .flatMap(value => {
            if (!value) return [];
            const raw = Array.isArray(value) ? value.join(' ') : String(value);
            return raw.match(/<[^>]+>|[^\s,]+/g) || [];
        })
        .map(item => item.trim())
        .filter(Boolean)));
}

function escapeLike(value) {
    return String(value || '').replace(/[\\%_]/g, '\\$&');
}

function buildThreadOrConditions(seedId, seedReplyTo, messageIds) {
    const conditions = [{ id: seedId }, { replyTo: seedId }];
    if (seedReplyTo) conditions.push({ id: seedReplyTo });

    if (messageIds.length > 0) {
        conditions.push({ messageId: { [Op.in]: messageIds } });
        conditions.push({ rfcInReplyTo: { [Op.in]: messageIds } });
        for (const msgId of messageIds.slice(0, 20)) {
            conditions.push({
                rfcReferences: { [Op.iLike]: `%${escapeLike(msgId)}%` },
            });
        }
    }
    return conditions;
}

function collectThreadMessageIds(emails) {
    const ids = new Set();
    for (const email of emails) {
        if (email.messageId) ids.add(email.messageId);
        if (email.rfcInReplyTo) ids.add(email.rfcInReplyTo);
        if (email.rfcReferences) {
            const refs = String(email.rfcReferences);
            const matches = refs.match(/<[^>]+>|[^\s,]+/g) || [];
            matches.forEach(match => ids.add(match.trim()));
        }
    }
    return Array.from(ids).filter(Boolean);
}

function sortThreadEmails(emails) {
    return [...emails].sort((a, b) => {
        const da = new Date(a.receivedAt || 0).getTime();
        const db = new Date(b.receivedAt || 0).getTime();
        if (da !== db) return da - db;
        return a.id - b.id;
    });
}

function toPositiveInteger(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function uniquePositiveIntegers(values) {
    return Array.from(new Set((values || []).map(toPositiveInteger).filter(Boolean)));
}

function getPlainEmail(email) {
    return email?.toJSON ? email.toJSON() : email;
}

function getThreadInclude(models = {}) {
    const AccountModel = models.MailAccount || MailAccount;
    const UserModel = models.User || User;
    return [
        {
            model: AccountModel,
            attributes: ['id', 'email', 'externalCode'],
            where: { removedAt: null },
            required: true,
        },
        { model: UserModel, as: 'sender', attributes: ['displayName'] },
    ];
}

function collectReferences(emails) {
    const references = new Set();
    for (const email of emails) {
        for (const value of extractMessageIds(email?.messageId, email?.rfcInReplyTo, email?.rfcReferences)) {
            references.add(value);
        }
    }
    return references;
}

function collectReplyTargets(emails) {
    return new Set((emails || [])
        .map(email => toPositiveInteger(email?.replyTo))
        .filter(Boolean));
}

function buildExpansionConditions({
    references,
    replyTargets,
    maxReferenceTerms = MAX_THREAD_REFERENCE_TERMS,
    maxExactReferenceTerms = MAX_THREAD_EXACT_REFERENCE_TERMS,
    maxReplyTargetTerms = MAX_THREAD_REPLY_TARGET_TERMS,
}) {
    const conditions = [];
    const replyTargetTerms = Array.from(replyTargets).slice(0, maxReplyTargetTerms);
    if (replyTargetTerms.length > 0) {
        conditions.push({ replyTo: { [Op.in]: replyTargetTerms } });
    }

    const exactReferenceTerms = Array.from(references).slice(0, maxExactReferenceTerms);
    if (exactReferenceTerms.length > 0) {
        conditions.push({ messageId: { [Op.in]: exactReferenceTerms } });
        conditions.push({ rfcInReplyTo: { [Op.in]: exactReferenceTerms } });
    }
    const likeReferenceTerms = Array.from(references).slice(0, maxReferenceTerms);
    for (const messageId of likeReferenceTerms) {
        conditions.push({
            rfcReferences: { [Op.iLike]: `%${escapeLike(messageId)}%` },
        });
    }
    return conditions;
}

function unionFind(ids) {
    const parents = new Map(ids.map(id => [id, id]));

    function find(id) {
        let current = id;
        while (parents.get(current) !== current) {
            current = parents.get(current);
        }
        let cursor = id;
        while (parents.get(cursor) !== cursor) {
            const next = parents.get(cursor);
            parents.set(cursor, current);
            cursor = next;
        }
        return current;
    }

    function join(left, right) {
        if (!parents.has(left) || !parents.has(right)) return;
        const leftRoot = find(left);
        const rightRoot = find(right);
        if (leftRoot !== rightRoot) parents.set(rightRoot, leftRoot);
    }

    return { parents, find, join };
}

function buildThreadComponents(emails, seedIds) {
    const plainEmails = emails.map(getPlainEmail).filter(Boolean);
    const ids = plainEmails.map(email => toPositiveInteger(email.id)).filter(Boolean);
    const byId = new Map(ids.map((id, index) => [id, plainEmails[index]]));
    const uf = unionFind(ids);
    const messageIdOwners = new Map();

    for (const email of plainEmails) {
        const accountKey = String(email.accountId);
        const messageId = String(email.messageId || '').trim();
        if (!messageId) continue;
        const key = `${accountKey}:${messageId}`;
        const owners = messageIdOwners.get(key) || [];
        owners.push(email.id);
        messageIdOwners.set(key, owners);
    }

    for (const email of plainEmails) {
        const emailId = toPositiveInteger(email.id);
        const replyTo = toPositiveInteger(email.replyTo);
        if (emailId && byId.has(replyTo)) uf.join(emailId, replyTo);
        const accountKey = String(email.accountId);
        const references = extractMessageIds(email.rfcInReplyTo, email.rfcReferences);
        for (const reference of references) {
            const owners = messageIdOwners.get(`${accountKey}:${reference}`) || [];
            for (const ownerId of owners) uf.join(emailId, ownerId);
        }
    }

    const groups = new Map();
    for (const email of plainEmails) {
        const emailId = toPositiveInteger(email.id);
        if (!emailId) continue;
        const root = uf.find(emailId);
        const group = groups.get(root) || { emails: [], seedIds: [] };
        group.emails.push(email);
        groups.set(root, group);
    }

    const seedIdSet = new Set(seedIds);
    for (const group of groups.values()) {
        group.seedIds = group.emails
            .map(email => email.id)
            .map(toPositiveInteger)
            .filter(id => seedIdSet.has(id));
    }
    return Array.from(groups.values()).filter(group => group.seedIds.length > 0);
}

function capThreadEmails({ emails, seedIds, maxEmailsPerThread }) {
    const sorted = sortThreadEmails(emails);
    const seedIdSet = new Set(seedIds);
    const seeds = sorted.filter(email => seedIdSet.has(toPositiveInteger(email.id)));
    const history = sorted.filter(email => !seedIdSet.has(toPositiveInteger(email.id)));
    if (history.length <= maxEmailsPerThread) {
        return { emails: sorted, truncated: false, omittedCount: 0 };
    }

    const selectedHistory = history.slice(-maxEmailsPerThread);
    const selectedIds = new Set([...seeds, ...selectedHistory].map(email => email.id));
    return {
        emails: sorted.filter(email => selectedIds.has(email.id)),
        truncated: true,
        omittedCount: sorted.length - selectedIds.size,
    };
}

/**
 * Load all seed threads with bounded, account-scoped set expansion.
 *
 * This deliberately returns connected components instead of invoking
 * getEmailThread() for every seed. The caller can therefore build one cache
 * lookup for the whole job and retain a fixed SQL-query upper bound.
 */
async function getEmailThreadsForSeeds(emailIds, options = {}) {
    const seedIds = uniquePositiveIntegers(emailIds);
    if (seedIds.length === 0) {
        return {
            seedEmails: [],
            threads: [],
            missingSeedIds: [],
            queryCount: 0,
            queryBudgetExceeded: false,
            truncated: false,
        };
    }

    const requestedAccountId = toPositiveInteger(options.accountId);
    const maxEmailsPerThread = Math.min(
        Math.max(Number(options.maxEmailsPerThread) || DEFAULT_MAX_EMAILS_PER_THREAD, 1),
        DEFAULT_MAX_EMAILS_PER_THREAD,
    );
    const maxTotalEmails = Math.max(
        seedIds.length,
        Number(options.maxTotalEmails) || DEFAULT_MAX_TOTAL_EMAILS,
    );
    const queryBudgetMs = Math.max(
        Number(options.queryBudgetMs) || DEFAULT_QUERY_BUDGET_MS,
        1,
    );
    const attributes = Array.isArray(options.attributes) && options.attributes.length > 0
        ? Array.from(new Set([...THREAD_QUERY_ATTRIBUTES, ...options.attributes]))
        : THREAD_QUERY_ATTRIBUTES;
    const emailModel = options.emailModel || options.models?.Email || Email;
    const include = getThreadInclude(options.models);
    const seedWhere = { id: { [Op.in]: seedIds } };
    if (requestedAccountId) seedWhere.accountId = requestedAccountId;

    let queryCount = 1;
    let queryDurationMs = 0;
    let queryBudgetExceeded = false;
    const seedQueryStartedAt = Date.now();
    const seedRows = await emailModel.findAll({
        where: seedWhere,
        attributes,
        include,
        order: [['receivedAt', 'ASC'], ['id', 'ASC']],
    });
    queryDurationMs += Date.now() - seedQueryStartedAt;
    queryBudgetExceeded ||= queryDurationMs > queryBudgetMs;
    const seedEmails = seedRows.map(getPlainEmail).filter(Boolean);
    const foundSeedIds = new Set(seedEmails.map(email => email.id));
    const missingSeedIds = seedIds.filter(id => !foundSeedIds.has(id));
    if (seedEmails.length === 0) {
        return {
            seedEmails,
            threads: [],
            missingSeedIds,
            queryCount,
            queryDurationMs,
            queryBudgetExceeded,
            truncated: false,
        };
    }

    const accountIds = uniquePositiveIntegers(seedEmails.map(email => email.accountId));
    const loaded = new Map(seedEmails.map(email => [email.id, email]));
    const references = collectReferences(seedEmails);
    const knownReferences = new Set(references);
    const replyTargets = new Set(seedEmails.map(email => email.id));
    for (const replyId of collectReplyTargets(seedEmails)) replyTargets.add(replyId);
    let referenceTermsUsed = 0;

    for (let round = 0; round < MAX_THREAD_EXPANSION_ROUNDS; round += 1) {
        if (queryBudgetExceeded) break;
        const remainingReferenceTerms = Math.max(0, MAX_THREAD_REFERENCE_TERMS - referenceTermsUsed);
        const conditions = buildExpansionConditions({
            references,
            replyTargets,
            maxReferenceTerms: remainingReferenceTerms,
            maxExactReferenceTerms: MAX_THREAD_EXACT_REFERENCE_TERMS,
        });
        if (conditions.length === 0 || loaded.size >= maxTotalEmails) break;
        referenceTermsUsed += Math.min(references.size, remainingReferenceTerms);

        queryCount += 1;
        const expansionQueryStartedAt = Date.now();
        const expansionRows = await emailModel.findAll({
            where: {
                accountId: { [Op.in]: accountIds },
                id: { [Op.notIn]: Array.from(loaded.keys()) },
                [Op.or]: conditions,
            },
            attributes,
            include,
            order: [['receivedAt', 'ASC'], ['id', 'ASC']],
            limit: Math.max(1, maxTotalEmails - loaded.size),
        });
        const expansionDurationMs = Date.now() - expansionQueryStartedAt;
        queryDurationMs += expansionDurationMs;
        queryBudgetExceeded ||= queryDurationMs > queryBudgetMs;
        const expansionEmails = expansionRows.map(getPlainEmail).filter(Boolean);
        if (expansionEmails.length === 0) break;
        if (queryBudgetExceeded) break;

        const roundReferences = collectReferences(expansionEmails);
        const nextReferences = Array.from(roundReferences).filter(reference => !knownReferences.has(reference));
        references.clear();
        for (const reference of nextReferences) references.add(reference);
        for (const reference of roundReferences) knownReferences.add(reference);
        for (const email of expansionEmails) {
            if (!loaded.has(email.id)) loaded.set(email.id, email);
            replyTargets.add(email.id);
            const replyId = toPositiveInteger(email.replyTo);
            if (replyId) replyTargets.add(replyId);
        }
    }

    const components = buildThreadComponents(Array.from(loaded.values()), seedIds);
    const seedOrder = new Map(seedIds.map((id, index) => [id, index]));
    let anyTruncated = false;
    const threads = components.map(component => {
        const seedComponentIds = component.seedIds.sort((left, right) => seedOrder.get(left) - seedOrder.get(right));
        const capped = capThreadEmails({
            emails: component.emails,
            seedIds: seedComponentIds,
            maxEmailsPerThread,
        });
        anyTruncated ||= capped.truncated;
        return {
            seed: capped.emails.find(email => email.id === seedComponentIds[0]) || component.emails[0],
            seedIds: seedComponentIds,
            emails: capped.emails,
            truncated: capped.truncated,
            omittedCount: capped.omittedCount,
        };
    });
    const bySeed = new Map();
    for (const thread of threads) {
        for (const seedId of thread.seedIds) bySeed.set(seedId, thread);
    }

    return {
        seedEmails,
        threads,
        bySeed,
        missingSeedIds,
        queryCount,
        queryDurationMs,
        queryBudgetExceeded,
        truncated: anyTruncated || loaded.size >= maxTotalEmails,
    };
}

async function getEmailThread(emailId, options = {}) {
    const queryOptions = {};
    if (Array.isArray(options.attributes) && options.attributes.length > 0) {
        queryOptions.attributes = options.attributes;
    }
    const seed = await findOperationalEmailByPk(emailId, queryOptions);
    if (!seed) return null;

    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 50);
    const accountWhere = { accountId: seed.accountId };
    const include = [
        {
            model: MailAccount,
            attributes: ['email'],
            where: { removedAt: null },
            required: true,
        },
        { model: User, as: 'sender', attributes: ['displayName'] },
    ];

    const initialMessageIds = extractMessageIds(seed.messageId, seed.rfcInReplyTo, seed.rfcReferences);
    const round1Conditions = buildThreadOrConditions(seed.id, seed.replyTo, initialMessageIds);

    const round1Emails = await Email.findAll({
        where: { ...accountWhere, [Op.or]: round1Conditions },
        ...(queryOptions.attributes ? { attributes: queryOptions.attributes } : {}),
        include,
        order: [['receivedAt', 'ASC'], ['id', 'ASC']],
        limit,
    });

    const round1MessageIds = collectThreadMessageIds(round1Emails);
    const round1ReplyTos = round1Emails
        .map(email => email.replyTo)
        .filter(id => id != null && id !== seed.id);
    const newMessageIds = round1MessageIds.filter(id => !initialMessageIds.includes(id));

    if (newMessageIds.length === 0 && round1ReplyTos.length === 0) {
        return { seed, emails: round1Emails };
    }

    const round2Conditions = [
        { id: { [Op.in]: round1ReplyTos.filter(id => !round1Emails.some(email => email.id === id)) } },
    ];
    if (newMessageIds.length > 0) {
        round2Conditions.push({ messageId: { [Op.in]: newMessageIds } });
        round2Conditions.push({ rfcInReplyTo: { [Op.in]: newMessageIds } });
        for (const msgId of newMessageIds.slice(0, 20)) {
            round2Conditions.push({
                rfcReferences: { [Op.iLike]: `%${escapeLike(msgId)}%` },
            });
        }
    }

    const round2Emails = await Email.findAll({
        where: { ...accountWhere, [Op.or]: round2Conditions },
        ...(queryOptions.attributes ? { attributes: queryOptions.attributes } : {}),
        include,
        order: [['receivedAt', 'ASC'], ['id', 'ASC']],
        limit,
    });

    const seenIds = new Set(round1Emails.map(email => email.id));
    const merged = [...round1Emails];
    for (const email of round2Emails) {
        if (!seenIds.has(email.id)) {
            seenIds.add(email.id);
            merged.push(email);
        }
    }

    return { seed, emails: sortThreadEmails(merged) };
}

// Summary and item views share the same two-round membership rules as the legacy thread.
const MEMBERSHIP_FIELDS = ['id','accountId','messageId','rfcInReplyTo','rfcReferences','replyTo','receivedAt'];
const DIRECTORY_FIELDS = ['id','accountId','direction','receivedAt','from','fromName','to','subject','preview','hasAttachment'];
function quoteHint(text) {
    for (const raw of String(text || '').split(/\r\n?|\n/)) {
        const line = raw.trim();
        if (line.length < 25 || /^(?:From|To|Cc|Bcc|Subject|Date|Sent|发件人|收件人|抄送|主题|日期|发送时间)\s*:|^On\s.{5,}wrote:$|^[-_=]{5,}|^>/i.test(line)) continue;
        return line.slice(0,90);
    }
    return null;
}

async function getThreadView(seedId, view, itemId) {
    if (view === 'item' && (typeof itemId !== 'string' || !/^[1-9]\d*$/.test(itemId) || !Number.isSafeInteger(Number(itemId)))) return null;
    const summary = view === 'summary';
    const attributes = summary ? [...new Set([...MEMBERSHIP_FIELDS,...DIRECTORY_FIELDS])] : MEMBERSHIP_FIELDS;
    const thread = await getEmailThread(seedId, {attributes});
    if (!thread) return null;
    const {seed} = thread;
    const members = thread.emails.filter(row => row.accountId === seed.accountId);
    if (!summary) {
        const id = Number(itemId);
        if (!members.some(row => row.id === id)) return null;
        // No GET /emails/:id here: that route also marks messages as read.
        return Email.findOne({ where: {id, accountId:seed.accountId}, include:[
            { model: MailAccount, attributes:['email'], where:{removedAt:null}, required:true },
            { model: User, as:'sender', attributes:['displayName'] },
        ] });
    }
    const prior = members.filter(row => row.id !== seed.id && +new Date(row.receivedAt) <= +new Date(seed.receivedAt));
    const hints = new Map();
    if (prior.length && seed.direction !== 'outgoing') {
        const {fn,col} = require('sequelize');
        const {stripHtml} = require('../utils/translationText');
        const rows = await Email.findAll({where:{accountId:seed.accountId,id:{[Op.in]:prior.map(row=>row.id)}},
            attributes:['id',[fn('left', col('Email.body'),4096),'textPrefix'],[fn('left', col('Email.htmlBody'),8192),'htmlPrefix']],
            include:[{model:MailAccount,attributes:[],where:{removedAt:null},required:true}],raw:true});
        for (const row of rows) hints.set(row.id,quoteHint(row.textPrefix || stripHtml(row.htmlPrefix || '')));
    }
    return { emailId:seed.id, count:members.length, results:members.map(row => ({
        ...Object.fromEntries(DIRECTORY_FIELDS.map(field => [field,row[field]])),
        preview: String(row.preview || '').slice(0,180),
        MailAccount: row.MailAccount ? {email:row.MailAccount.email} : undefined,
        quoteHint:hints.get(row.id) || null, summaryOnly:true,
    })) };
}

module.exports = {
    getThreadView,
    getEmailThread,
    getEmailThreadsForSeeds,
    extractMessageIds,
    buildThreadOrConditions,
    collectThreadMessageIds,
    _internal: {
        escapeLike,
        sortThreadEmails,
        THREAD_QUERY_ATTRIBUTES,
        MAX_THREAD_REFERENCE_TERMS,
        MAX_THREAD_EXACT_REFERENCE_TERMS,
        MAX_THREAD_REPLY_TARGET_TERMS,
        MAX_THREAD_EXPANSION_ROUNDS,
        DEFAULT_MAX_EMAILS_PER_THREAD,
        DEFAULT_MAX_TOTAL_EMAILS,
        DEFAULT_QUERY_BUDGET_MS,
        buildThreadComponents,
        capThreadEmails,
    },
};
