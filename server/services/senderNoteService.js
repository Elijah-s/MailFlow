const { Op } = require('sequelize');
const { Email, SenderNote, User } = require('../models');

const DISABLED_REASONS = {
    UNRESOLVED_CUSTOMER_EMAIL: 'unresolved_customer_email',
};

const DEFAULT_HISTORICAL_LIMIT = 20;
const DEFAULT_HISTORICAL_SCAN_BATCH_SIZE = 500;

function normalizeCustomerEmail(value) {
    const raw = String(value || '').trim();
    if (!raw || raw.toLowerCase() === 'unknown') return null;

    const matches = raw.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig) || [];
    const unique = Array.from(new Set(matches.map(item => item.trim().toLowerCase())));
    if (unique.length !== 1) return null;

    const candidate = unique[0];
    if (candidate.includes('..')) return null;
    const [localPart, domain] = candidate.split('@');
    if (!localPart || !domain || domain.startsWith('.') || domain.endsWith('.')) return null;
    return candidate;
}

function getModelValue(row, key) {
    if (!row) return undefined;
    if (typeof row.get === 'function') return row.get(key);
    return row[key];
}

function toPlain(row) {
    return row?.toJSON ? row.toJSON() : row;
}

async function resolveCustomerEmailForEmail(email, options = {}) {
    const EmailModel = options.EmailModel || Email;
    if (!email) {
        return {
            customerEmail: null,
            rawCustomerEmail: null,
            disabledReason: DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL,
            sourceEmail: null,
        };
    }

    const direction = getModelValue(email, 'direction') || 'incoming';
    if (direction === 'outgoing') {
        const replyTo = getModelValue(email, 'replyTo');
        if (!replyTo) {
            const rawTo = String(getModelValue(email, 'to') || '').trim();
            const toParts = rawTo.split(/[;,]/).map(part => part.trim()).filter(Boolean);
            if (toParts.length === 1) {
                const customerEmail = normalizeCustomerEmail(toParts[0]);
                if (customerEmail) {
                    return {
                        customerEmail,
                        rawCustomerEmail: toParts[0],
                        disabledReason: null,
                        sourceEmail: email,
                    };
                }
            }
            return {
                customerEmail: null,
                rawCustomerEmail: null,
                disabledReason: DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL,
                sourceEmail: null,
            };
        }

        const original = await EmailModel.findByPk(replyTo);
        if (!original || getModelValue(original, 'direction') === 'outgoing') {
            return {
                customerEmail: null,
                rawCustomerEmail: null,
                disabledReason: DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL,
                sourceEmail: original || null,
            };
        }

        if (getModelValue(original, 'accountId') !== getModelValue(email, 'accountId')) {
            return {
                customerEmail: null,
                rawCustomerEmail: null,
                disabledReason: DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL,
                sourceEmail: original,
            };
        }

        const rawCustomerEmail = String(getModelValue(original, 'from') || '');
        const customerEmail = normalizeCustomerEmail(rawCustomerEmail);
        return {
            customerEmail,
            rawCustomerEmail,
            disabledReason: customerEmail ? null : DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL,
            sourceEmail: original,
        };
    }

    const rawCustomerEmail = String(getModelValue(email, 'from') || '');
    const customerEmail = normalizeCustomerEmail(rawCustomerEmail);
    return {
        customerEmail,
        rawCustomerEmail,
        disabledReason: customerEmail ? null : DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL,
        sourceEmail: email,
    };
}

function serializeSenderNote(row) {
    if (!row) return null;
    const note = toPlain(row);
    const updater = note.updater || row.updater || null;
    return {
        id: Number(note.id),
        accountId: Number(note.accountId),
        customerEmail: note.normalizedSenderEmail,
        note: note.note || '',
        source: note.source || 'manual',
        sourceEmailId: note.sourceEmailId == null ? null : Number(note.sourceEmailId),
        createdAt: note.createdAt instanceof Date ? note.createdAt.toISOString() : note.createdAt,
        updatedAt: note.updatedAt instanceof Date ? note.updatedAt.toISOString() : note.updatedAt,
        updatedBy: updater ? {
            id: Number(getModelValue(updater, 'id')),
            displayName: getModelValue(updater, 'displayName'),
        } : null,
    };
}

function serializeHistoricalNote(email, seedEmailId) {
    const row = toPlain(email);
    return {
        emailId: Number(row.id),
        subject: row.subject || '',
        receivedAt: row.receivedAt instanceof Date ? row.receivedAt.toISOString() : row.receivedAt,
        direction: row.direction || 'incoming',
        note: row.notes || '',
        isCurrentEmail: Number(row.id) === Number(seedEmailId),
    };
}

async function findHistoricalNotes({ seedEmail, customerEmail, limit = DEFAULT_HISTORICAL_LIMIT, options = {} }) {
    const EmailModel = options.EmailModel || Email;
    const effectiveLimit = Math.min(Math.max(Number(limit) || DEFAULT_HISTORICAL_LIMIT, 1), 50);
    const batchSize = Math.max(Number(options.historicalScanBatchSize) || DEFAULT_HISTORICAL_SCAN_BATCH_SIZE, effectiveLimit + 1);

    const matched = [];
    const seedAccountId = Number(getModelValue(seedEmail, 'accountId'));
    let offset = 0;

    while (matched.length <= effectiveLimit) {
        const candidates = await EmailModel.findAll({
            where: {
                accountId: seedAccountId,
                notes: { [Op.ne]: null },
            },
            attributes: ['id', 'accountId', 'from', 'to', 'subject', 'receivedAt', 'direction', 'replyTo', 'notes'],
            order: [['receivedAt', 'DESC'], ['id', 'DESC']],
            limit: batchSize,
            offset,
        });

        if (!candidates.length) break;

        for (const candidate of candidates) {
            const note = String(getModelValue(candidate, 'notes') || '').trim();
            if (!note) continue;
            if (Number(getModelValue(candidate, 'accountId')) !== seedAccountId) continue;

            const resolved = await resolveCustomerEmailForEmail(candidate, { EmailModel });
            if (resolved.customerEmail !== customerEmail) continue;
            matched.push(serializeHistoricalNote(candidate, getModelValue(seedEmail, 'id')));
            if (matched.length > effectiveLimit) break;
        }

        if (candidates.length < batchSize) break;
        offset += batchSize;
    }

    return {
        historicalNotes: matched.slice(0, effectiveLimit),
        hasMoreHistoricalNotes: matched.length > effectiveLimit,
    };
}

async function getSenderNoteResponse(emailId, options = {}) {
    const EmailModel = options.EmailModel || Email;
    const SenderNoteModel = options.SenderNoteModel || SenderNote;
    const UserModel = options.UserModel || User;

    const seedEmail = await EmailModel.findByPk(emailId);
    if (!seedEmail) return null;

    const accountId = getModelValue(seedEmail, 'accountId');
    const resolved = await resolveCustomerEmailForEmail(seedEmail, { EmailModel });
    if (!resolved.customerEmail) {
        return {
            emailId: Number(getModelValue(seedEmail, 'id')),
            accountId: Number(accountId),
            customerEmail: null,
            disabledReason: resolved.disabledReason,
            senderNote: null,
            historicalNotes: [],
            hasMoreHistoricalNotes: false,
        };
    }

    const [senderNote, historicalResult] = await Promise.all([
        SenderNoteModel.findOne({
            where: {
                accountId,
                normalizedSenderEmail: resolved.customerEmail,
            },
            include: UserModel ? [{ model: UserModel, as: 'updater', attributes: ['id', 'displayName'] }] : undefined,
        }),
        findHistoricalNotes({
            seedEmail,
            customerEmail: resolved.customerEmail,
            limit: options.limit,
            options,
        }),
    ]);

    return {
        emailId: Number(getModelValue(seedEmail, 'id')),
        accountId: Number(accountId),
        customerEmail: resolved.customerEmail,
        disabledReason: null,
        senderNote: serializeSenderNote(senderNote),
        historicalNotes: historicalResult.historicalNotes,
        hasMoreHistoricalNotes: historicalResult.hasMoreHistoricalNotes,
    };
}

async function upsertSenderNoteForEmail(emailId, note, actorUserId, options = {}) {
    const EmailModel = options.EmailModel || Email;
    const SenderNoteModel = options.SenderNoteModel || SenderNote;

    const seedEmail = await EmailModel.findByPk(emailId);
    if (!seedEmail) return null;

    const resolved = await resolveCustomerEmailForEmail(seedEmail, { EmailModel });
    if (!resolved.customerEmail) {
        const error = new Error('Unable to resolve customer email for sender note');
        error.code = DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL;
        throw error;
    }

    const accountId = getModelValue(seedEmail, 'accountId');
    const where = {
        accountId,
        normalizedSenderEmail: resolved.customerEmail,
    };
    const payload = {
        accountId,
        senderEmail: resolved.rawCustomerEmail || resolved.customerEmail,
        normalizedSenderEmail: resolved.customerEmail,
        note: String(note ?? ''),
        source: 'manual',
        sourceEmailId: getModelValue(seedEmail, 'id'),
        updatedBy: actorUserId || null,
    };

    if (typeof SenderNoteModel.upsert === 'function') {
        await SenderNoteModel.upsert({
            ...payload,
            createdBy: actorUserId || null,
        }, {
            conflictFields: ['accountId', 'normalizedSenderEmail'],
        });
        return SenderNoteModel.findOne({ where });
    }

    const existing = await SenderNoteModel.findOne({ where });
    if (existing) {
        await existing.update(payload);
        return existing;
    }
    return SenderNoteModel.create({
        ...payload,
        createdBy: actorUserId || null,
    });
}

async function buildSenderNoteBackfillPlan(options = {}) {
    const EmailModel = options.EmailModel || Email;
    const SenderNoteModel = options.SenderNoteModel || SenderNote;
    const apply = options.apply === true;
    const created = [];
    const skippedExisting = [];
    const unresolved = [];
    const groups = new Map();

    const emails = await EmailModel.findAll({
        where: {
            notes: { [Op.ne]: null },
        },
        attributes: ['id', 'accountId', 'from', 'to', 'subject', 'receivedAt', 'direction', 'replyTo', 'notes'],
        order: [['receivedAt', 'DESC'], ['id', 'DESC']],
    });

    for (const email of emails) {
        const note = String(getModelValue(email, 'notes') || '').trim();
        if (!note) continue;

        const resolved = await resolveCustomerEmailForEmail(email, { EmailModel });
        if (!resolved.customerEmail) {
            unresolved.push({
                emailId: Number(getModelValue(email, 'id')),
                accountId: Number(getModelValue(email, 'accountId')),
                direction: getModelValue(email, 'direction') || 'incoming',
                rawSender: getModelValue(email, 'from') || null,
                reason: resolved.disabledReason,
            });
            continue;
        }

        const key = `${getModelValue(email, 'accountId')}:${resolved.customerEmail}`;
        if (!groups.has(key)) {
            groups.set(key, {
                accountId: getModelValue(email, 'accountId'),
                customerEmail: resolved.customerEmail,
                rawCustomerEmail: resolved.rawCustomerEmail || resolved.customerEmail,
                sourceEmailId: getModelValue(email, 'id'),
                note,
                receivedAt: getModelValue(email, 'receivedAt'),
            });
        }
    }

    for (const group of groups.values()) {
        const existing = await SenderNoteModel.findOne({
            where: {
                accountId: group.accountId,
                normalizedSenderEmail: group.customerEmail,
            },
        });

        if (existing) {
            skippedExisting.push(group);
            continue;
        }

        if (apply) {
            await SenderNoteModel.create({
                accountId: group.accountId,
                senderEmail: group.rawCustomerEmail,
                normalizedSenderEmail: group.customerEmail,
                note: group.note,
                source: 'backfill_latest_email_note',
                sourceEmailId: group.sourceEmailId,
                createdBy: null,
                updatedBy: null,
                metadata: { backfilledAt: new Date().toISOString() },
            });
        }
        created.push(group);
    }

    return {
        mode: apply ? 'apply' : 'dry-run',
        totalGroups: groups.size,
        createCount: created.length,
        skipExistingCount: skippedExisting.length,
        unresolvedCount: unresolved.length,
        groupsToCreate: created,
        skippedExisting,
        unresolved,
    };
}

module.exports = {
    DISABLED_REASONS,
    DEFAULT_HISTORICAL_LIMIT,
    DEFAULT_HISTORICAL_SCAN_BATCH_SIZE,
    normalizeCustomerEmail,
    resolveCustomerEmailForEmail,
    getSenderNoteResponse,
    upsertSenderNoteForEmail,
    buildSenderNoteBackfillPlan,
    _internal: {
        getModelValue,
        serializeSenderNote,
        serializeHistoricalNote,
        findHistoricalNotes,
    },
};
