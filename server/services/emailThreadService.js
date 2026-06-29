const { Op } = require('sequelize');
const { Email, MailAccount, User } = require('../models');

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

async function getEmailThread(emailId, options = {}) {
    const seed = await Email.findByPk(emailId);
    if (!seed) return null;

    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 50);
    const accountWhere = { accountId: seed.accountId };
    const include = [
        { model: MailAccount, attributes: ['email'] },
        { model: User, as: 'sender', attributes: ['displayName'] },
    ];

    const initialMessageIds = extractMessageIds(seed.messageId, seed.rfcInReplyTo, seed.rfcReferences);
    const round1Conditions = buildThreadOrConditions(seed.id, seed.replyTo, initialMessageIds);

    const round1Emails = await Email.findAll({
        where: { ...accountWhere, [Op.or]: round1Conditions },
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

module.exports = {
    getEmailThread,
    extractMessageIds,
    buildThreadOrConditions,
    collectThreadMessageIds,
    _internal: {
        escapeLike,
        sortThreadEmails,
    },
};
