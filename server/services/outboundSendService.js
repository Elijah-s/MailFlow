const crypto = require('crypto');
const { Op } = require('sequelize');
const models = require('../models');
const {
    tryAcquireAdvisoryLock: defaultTryAcquireAdvisoryLock,
} = require('./dbLocks');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OUTBOUND_OPERATION_TYPES = new Set(['reply', 'forward', 'compose']);
const COMPLETED_STATUSES = new Set(['sent', 'reconciled']);
const UNCERTAIN_STATUSES = new Set(['sending', 'unknown', 'failed_terminal']);
const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;

const OUTBOUND_SEND_CODES = Object.freeze({
    INVALID_IDEMPOTENCY_KEY: 'OUTBOUND_IDEMPOTENCY_KEY_INVALID',
    ACTIVE: 'OUTBOUND_SEND_IN_PROGRESS',
    KEY_REUSED: 'OUTBOUND_IDEMPOTENCY_KEY_REUSED',
    UNKNOWN: 'OUTBOUND_SEND_UNKNOWN',
});

class OutboundSendError extends Error {
    constructor(code, message, status = 409, details = null) {
        super(message);
        this.name = 'OutboundSendError';
        this.code = code;
        this.status = status;
        this.details = details;
        this.expose = true;
    }
}

function resolveDependencies(overrides = {}) {
    return {
        sequelize: overrides.sequelize || models.sequelize,
        outboundSendLockSequelize: overrides.outboundSendLockSequelize || models.outboundSendLockSequelize,
        OutboundSendAttempt: overrides.OutboundSendAttempt || models.OutboundSendAttempt,
        Email: overrides.Email || models.Email,
        tryAcquireAdvisoryLock: overrides.tryAcquireAdvisoryLock || defaultTryAcquireAdvisoryLock,
        now: overrides.now || (() => new Date()),
        logger: overrides.logger || console,
    };
}

function normalizeIdempotencyKey(value) {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const normalized = String(value).trim().toLowerCase();
    if (!UUID_PATTERN.test(normalized)) {
        throw new OutboundSendError(
            OUTBOUND_SEND_CODES.INVALID_IDEMPOTENCY_KEY,
            'Idempotency-Key 必须是有效的 UUID',
            400,
        );
    }
    return normalized;
}

const SAFE_MESSAGE_ID_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function extractSafeMessageIdDomain(senderEmail) {
    const raw = String(senderEmail || '').trim().toLowerCase();
    const atIndex = raw.lastIndexOf('@');
    if (atIndex < 0) return 'mailflow.local';
    const domain = raw.slice(atIndex + 1).replace(/[>\s\r\n]+$/g, '');
    return SAFE_MESSAGE_ID_DOMAIN.test(domain) ? domain : 'mailflow.local';
}

function createWireMessageId(senderEmail = null) {
    return `<${crypto.randomUUID()}@${extractSafeMessageIdDomain(senderEmail)}>`;
}

function normalizeRecipientValues(value) {
    const values = Array.isArray(value) ? value : [value];
    return values
        .flatMap(item => String(item || '').split(/[;,]/))
        .map(item => item.trim().toLowerCase())
        .filter(Boolean)
        .sort();
}

function attachmentIdentityDigest(attachment) {
    const identity = [
        attachment?.filename || '',
        attachment?.storedPath || attachment?.path || '',
        attachment?.size ?? null,
        attachment?.contentType || '',
    ];
    return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function getFingerprintSecret() {
    const secret = process.env.OUTBOUND_IDEMPOTENCY_SECRET || process.env.JWT_SECRET;
    if (!secret && process.env.NODE_ENV === 'production') {
        throw new Error('OUTBOUND_IDEMPOTENCY_SECRET or JWT_SECRET is required in production');
    }
    return secret || 'development-only-outbound-idempotency-fingerprint';
}

function buildRequestFingerprint({
    operationType,
    actorUserId = null,
    accountId,
    sourceEmailId,
    recipients = {},
    subject = '',
    isHtml = false,
    content = '',
    attachments = [],
    forwardVersion = null,
} = {}) {
    if (!OUTBOUND_OPERATION_TYPES.has(operationType)) {
        throw new Error('Unsupported outbound operation type');
    }

    const canonicalPayload = {
        operationType,
        actorUserId: actorUserId === null || actorUserId === undefined ? null : Number(actorUserId),
        accountId: Number(accountId),
        sourceEmailId: sourceEmailId === null || sourceEmailId === undefined ? null : Number(sourceEmailId),
        recipients: {
            to: normalizeRecipientValues(recipients.to),
            cc: normalizeRecipientValues(recipients.cc),
            bcc: normalizeRecipientValues(recipients.bcc),
        },
        subject: String(subject || '').trim(),
        isHtml: Boolean(isHtml),
        content: String(content || ''),
        attachments: (Array.isArray(attachments) ? attachments : [])
            .map(attachmentIdentityDigest)
            .sort(),
    };
    if (operationType === 'forward' && Number(forwardVersion) === 2) {
        canonicalPayload.forwardVersion = 2;
    }

    return crypto.createHmac('sha256', getFingerprintSecret())
        .update(JSON.stringify(canonicalPayload))
        .digest('hex');
}

// Recovery needs the identity fields that cannot be reconstructed from a hash.
// Keep this metadata deliberately smaller than the request: message content and
// attachment data remain represented only by requestFingerprint.
function buildSendMetadata(sendContext) {
    if (!sendContext || typeof sendContext !== 'object' || Array.isArray(sendContext)) return null;
    const metadata = {};
    for (const field of ['senderEmail', 'subject', 'to', 'cc', 'bcc']) {
        if (sendContext[field] !== undefined) metadata[field] = sendContext[field];
    }
    return Object.keys(metadata).length > 0 ? metadata : null;
}

function outboundLockName(idempotencyKey) {
    return `outbound-send-idempotency:${idempotencyKey}`;
}

function opaqueIdentifier(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

function safeErrorCode(error) {
    const value = String(error?.code || error?.smtpErrorCode || '').toUpperCase();
    return /^[A-Z0-9_-]{1,64}$/.test(value) ? value : 'UNCLASSIFIED';
}

function logStateTransition(deps, { operationType, accountId, attemptId, from, to }) {
    deps.logger.log?.(JSON.stringify({
        event: 'outbound_send_attempt_state',
        operation: operationType,
        accountId: Number(accountId),
        attemptId: opaqueIdentifier(attemptId),
        from: from || null,
        to,
    }));
}

function isKnownPreAcceptanceError(error) {
    return error?.smtpOutcome === 'rejected_before_acceptance'
        || error?.outboundOutcome === 'rejected_before_acceptance';
}

function isAmbiguousSendResult(sendResult) {
    return Array.isArray(sendResult?.rejected) && sendResult.rejected.length > 0
        || Array.isArray(sendResult?.pending) && sendResult.pending.length > 0;
}

function makeUnknownError() {
    return new OutboundSendError(
        OUTBOUND_SEND_CODES.UNKNOWN,
        '发送结果尚未确认，请勿重复发送，等待系统对账',
        409,
        { status: 'unknown' },
    );
}

function makeActiveError() {
    return new OutboundSendError(
        OUTBOUND_SEND_CODES.ACTIVE,
        '该发送请求正在处理中，请稍后查询',
        202,
        { status: 'sending', retryAfterMs: 1000 },
    );
}

function makeKeyReuseError() {
    return new OutboundSendError(
        OUTBOUND_SEND_CODES.KEY_REUSED,
        'Idempotency-Key 已用于不同的发送请求',
        409,
    );
}

function sameNullableId(left, right) {
    if (left === null || left === undefined || right === null || right === undefined) {
        return (left === null || left === undefined) && (right === null || right === undefined);
    }
    return Number(left) === Number(right);
}

function isSameAttemptScope(attempt, context) {
    return attempt.operationType === context.operationType
        && sameNullableId(attempt.actorUserId, context.actorUserId)
        && Number(attempt.accountId) === Number(context.accountId)
        && sameNullableId(attempt.sourceEmailId, context.sourceEmailId);
}

function assertAttemptMatches(attempt, context) {
    if (!isSameAttemptScope(attempt, context)
        || String(attempt.requestFingerprint).toLowerCase() !== String(context.requestFingerprint).toLowerCase()) {
        throw makeKeyReuseError();
    }
}

function getTransactionLock(transaction) {
    return transaction?.LOCK?.UPDATE;
}

async function runTransaction(deps, callback) {
    if (typeof deps.sequelize?.transaction !== 'function') {
        throw new Error('Outbound send persistence requires a database transaction');
    }
    return deps.sequelize.transaction(callback);
}

async function findAttemptById(deps, id, transaction, lock = false) {
    return deps.OutboundSendAttempt.findByPk(id, {
        transaction,
        ...(lock && getTransactionLock(transaction) ? { lock: getTransactionLock(transaction) } : {}),
    });
}

async function beginKeyedAttempt(deps, context, idempotencyKey) {
    return runTransaction(deps, async transaction => {
        let attempt = await deps.OutboundSendAttempt.findOne({
            where: { idempotencyKey },
            transaction,
            ...(getTransactionLock(transaction) ? { lock: getTransactionLock(transaction) } : {}),
        });

        if (!attempt) {
            attempt = await deps.OutboundSendAttempt.create({
                idempotencyKey,
                operationType: context.operationType,
                actorUserId: context.actorUserId ?? null,
                accountId: context.accountId,
                sourceEmailId: context.sourceEmailId ?? null,
                requestFingerprint: context.requestFingerprint,
                sendMetadata: buildSendMetadata(context.sendContext),
                wireMessageId: createWireMessageId(context.sendContext?.senderEmail),
                status: 'sending',
                attemptCount: 1,
            }, { transaction });
            logStateTransition(deps, {
                operationType: context.operationType,
                accountId: context.accountId,
                attemptId: attempt.id,
                from: null,
                to: 'sending',
            });
            return { kind: 'send', attempt };
        }

        assertAttemptMatches(attempt, context);

        if (COMPLETED_STATUSES.has(attempt.status)) {
            return { kind: 'completed', attempt };
        }

        if (attempt.status === 'failed_retryable') {
            const previousStatus = attempt.status;
            await attempt.update({
                status: 'sending',
                attemptCount: Number(attempt.attemptCount || 1) + 1,
                lastErrorCode: null,
                resolutionSource: null,
            }, { transaction });
            logStateTransition(deps, {
                operationType: context.operationType,
                accountId: context.accountId,
                attemptId: attempt.id,
                from: previousStatus,
                to: 'sending',
            });
            return { kind: 'send', attempt };
        }

        if (UNCERTAIN_STATUSES.has(attempt.status)) {
            return { kind: 'uncertain', attempt };
        }

        return { kind: 'uncertain', attempt };
    });
}

function isCompletedStateCorrection(attempt, updates) {
    // A completed attempt whose outgoing email row disappeared is ambiguous, not proven
    // delivered. Demoting it to `unknown` is safe because `unknown` is still never resent.
    return COMPLETED_STATUSES.has(attempt.status)
        && updates.status === 'unknown'
        && updates.resolutionSource === 'completed_email_missing';
}

async function updateAttemptState(deps, attemptId, updates) {
    return runTransaction(deps, async transaction => {
        const attempt = await findAttemptById(deps, attemptId, transaction, true);
        if (!attempt) return null;

        if (COMPLETED_STATUSES.has(attempt.status)
            && updates.status !== attempt.status
            && !isCompletedStateCorrection(attempt, updates)) {
            return attempt;
        }

        const previousStatus = attempt.status;
        await attempt.update(updates, { transaction });
        if (updates.status && updates.status !== previousStatus) {
            logStateTransition(deps, {
                operationType: attempt.operationType,
                accountId: attempt.accountId,
                attemptId: attempt.id,
                from: previousStatus,
                to: updates.status,
            });
        }
        return attempt;
    });
}

function buildReplaySendResult(attempt, outgoingEmail = null) {
    const from = outgoingEmail?.from;
    const senderEmail = String(from || '').match(/<([^>]+)>/)?.[1] || from || null;
    return {
        success: true,
        messageId: attempt.wireMessageId,
        response: null,
        senderEmail,
    };
}

function getAttemptValue(attempt, field) {
    if (typeof attempt?.get === 'function') return attempt.get(field);
    return attempt?.[field];
}

function buildRecoveryContext(attempt) {
    const sendMetadata = getAttemptValue(attempt, 'sendMetadata');
    if (!sendMetadata || typeof sendMetadata !== 'object' || Array.isArray(sendMetadata)) return null;
    if (!['senderEmail', 'subject', 'to', 'cc', 'bcc'].every(field => (
        Object.prototype.hasOwnProperty.call(sendMetadata, field)
    ))) return null;
    return {
        actorUserId: getAttemptValue(attempt, 'actorUserId') ?? null,
        sendContext: sendMetadata,
    };
}

async function findCompletedEmail(deps, attempt) {
    if (!attempt.outgoingEmailId || typeof deps.Email?.findByPk !== 'function') return null;
    return deps.Email.findByPk(attempt.outgoingEmailId);
}

async function reconcileAttempt({ deps, attempt, context, findExistingOutgoing, finalizeSend }) {
    if (typeof findExistingOutgoing !== 'function' || typeof finalizeSend !== 'function') return null;

    return runTransaction(deps, async transaction => {
        const lockedAttempt = await findAttemptById(deps, attempt.id, transaction, true);
        if (!lockedAttempt) return null;
        if (COMPLETED_STATUSES.has(lockedAttempt.status) && lockedAttempt.outgoingEmailId) {
            const completedEmail = await findCompletedEmail(deps, lockedAttempt);
            if (completedEmail) {
                return {
                    sendResult: buildReplaySendResult(lockedAttempt, completedEmail),
                    sentEmail: completedEmail,
                    attempt: lockedAttempt,
                    replay: true,
                };
            }
        }

        const existingEmail = await findExistingOutgoing({
            attempt: lockedAttempt,
            context,
            transaction,
            reconciliation: true,
        });
        if (!existingEmail) return null;

        const finalized = await finalizeSend({
            attempt: lockedAttempt,
            sendResult: buildReplaySendResult(lockedAttempt, existingEmail),
            existingEmail,
            context,
            transaction,
            reconciliation: true,
        });
        const sentEmail = finalized?.outgoingEmail || existingEmail;
        if (!sentEmail?.id) throw new Error('Outbound reconciliation did not return an outgoing email');

        const previousStatus = lockedAttempt.status;
        await lockedAttempt.update({
            status: 'reconciled',
            outgoingEmailId: sentEmail.id,
            resolvedAt: deps.now(),
            resolutionSource: 'wire_message_reconciliation',
            lastErrorCode: null,
        }, { transaction });
        if (previousStatus !== 'reconciled') {
            logStateTransition(deps, {
                operationType: lockedAttempt.operationType,
                accountId: lockedAttempt.accountId,
                attemptId: lockedAttempt.id,
                from: previousStatus,
                to: 'reconciled',
            });
        }
        return {
            sendResult: buildReplaySendResult(lockedAttempt, sentEmail),
            sentEmail,
            attempt: lockedAttempt,
            replay: true,
        };
    });
}

async function finalizeAttempt({ deps, attempt, sendResult, context, findExistingOutgoing, finalizeSend }) {
    return runTransaction(deps, async transaction => {
        const lockedAttempt = await findAttemptById(deps, attempt.id, transaction, true);
        if (!lockedAttempt) throw new Error('Outbound send attempt disappeared before finalization');
        assertAttemptMatches(lockedAttempt, context);

        if (COMPLETED_STATUSES.has(lockedAttempt.status) && lockedAttempt.outgoingEmailId) {
            const completedEmail = await findCompletedEmail(deps, lockedAttempt);
            if (completedEmail) {
                return {
                    sendResult: buildReplaySendResult(lockedAttempt, completedEmail),
                    sentEmail: completedEmail,
                    attempt: lockedAttempt,
                    replay: true,
                };
            }
        }
        if (lockedAttempt.status !== 'sending') throw makeUnknownError();

        const existingEmail = typeof findExistingOutgoing === 'function'
            ? await findExistingOutgoing({ attempt: lockedAttempt, context, transaction, reconciliation: false })
            : null;
        const finalized = await finalizeSend({
            attempt: lockedAttempt,
            sendResult: { ...sendResult, messageId: lockedAttempt.wireMessageId },
            existingEmail,
            context,
            transaction,
            reconciliation: false,
        });
        const sentEmail = finalized?.outgoingEmail;
        if (!sentEmail?.id) throw new Error('Outbound finalization did not return an outgoing email');

        const nextStatus = finalized.resolutionSource === 'wire_message_reconciliation'
            ? 'reconciled'
            : 'sent';
        await lockedAttempt.update({
            status: nextStatus,
            outgoingEmailId: sentEmail.id,
            smtpAcceptedAt: deps.now(),
            resolvedAt: deps.now(),
            lastErrorCode: null,
            resolutionSource: finalized.resolutionSource || 'smtp_local_finalization',
        }, { transaction });
        logStateTransition(deps, {
            operationType: lockedAttempt.operationType,
            accountId: lockedAttempt.accountId,
            attemptId: lockedAttempt.id,
            from: 'sending',
            to: nextStatus,
        });

        return {
            sendResult: { ...sendResult, messageId: lockedAttempt.wireMessageId },
            sentEmail,
            attempt: lockedAttempt,
            replay: false,
        };
    });
}

async function executeLegacySend({ send, finalizeSend, context, deps }) {
    const sendResult = await send({ wireMessageId: null });
    if (isAmbiguousSendResult(sendResult)) {
        throw makeUnknownError();
    }

    // Wrap post-SMTP persistence in a transaction so Emails + EmailInlineImageRefs
    // + source email status updates remain atomic even for unkeyed callers.
    const runFinalize = (transaction) => finalizeSend({
        attempt: null,
        sendResult,
        existingEmail: null,
        context,
        transaction,
        reconciliation: false,
    });
    const finalized = typeof deps?.sequelize?.transaction === 'function'
        ? await deps.sequelize.transaction(async (transaction) => runFinalize(transaction))
        : await runFinalize(null);
    const sentEmail = finalized?.outgoingEmail;
    if (!sentEmail?.id) throw new Error('Outbound finalization did not return an outgoing email');

    return {
        sendResult,
        sentEmail,
        attempt: null,
        replay: false,
    };
}

async function executeOutboundSend({
    idempotencyKey,
    operationType,
    actorUserId = null,
    accountId,
    sourceEmailId,
    requestFingerprint,
    send,
    findExistingOutgoing,
    finalizeSend,
    sendContext = null,
    dependencies = {},
} = {}) {
    const deps = resolveDependencies(dependencies);
    const normalizedKey = normalizeIdempotencyKey(idempotencyKey);
    const context = {
        operationType,
        actorUserId,
        accountId,
        sourceEmailId,
        requestFingerprint,
        sendContext,
    };

    if (!OUTBOUND_OPERATION_TYPES.has(operationType)) throw new Error('Unsupported outbound operation type');
    if (typeof send !== 'function' || typeof finalizeSend !== 'function') {
        throw new Error('Outbound send requires send and finalize callbacks');
    }

    if (!normalizedKey) {
        return executeLegacySend({ send, finalizeSend, context, deps });
    }

    if (!/^[0-9a-f]{64}$/i.test(String(requestFingerprint || ''))) {
        throw new Error('Outbound request fingerprint is invalid');
    }

    const lock = await deps.tryAcquireAdvisoryLock(
        deps.outboundSendLockSequelize,
        outboundLockName(normalizedKey),
    );
    if (!lock?.acquired) throw makeActiveError();

    try {
        const decision = await beginKeyedAttempt(deps, context, normalizedKey);

        if (decision.kind === 'completed') {
            const completedEmail = await findCompletedEmail(deps, decision.attempt);
            if (completedEmail) {
                return {
                    sendResult: buildReplaySendResult(decision.attempt, completedEmail),
                    sentEmail: completedEmail,
                    attempt: decision.attempt,
                    replay: true,
                };
            }

            const reconciled = await reconcileAttempt({
                deps,
                attempt: decision.attempt,
                context,
                findExistingOutgoing,
                finalizeSend,
            });
            if (reconciled) return reconciled;
            await updateAttemptState(deps, decision.attempt.id, {
                status: 'unknown',
                resolvedAt: deps.now(),
                resolutionSource: 'completed_email_missing',
                lastErrorCode: 'OUTGOING_EMAIL_MISSING',
            });
            throw makeUnknownError();
        }

        if (decision.kind === 'uncertain') {
            const reconciled = await reconcileAttempt({
                deps,
                attempt: decision.attempt,
                context,
                findExistingOutgoing,
                finalizeSend,
            });
            if (reconciled) return reconciled;

            await updateAttemptState(deps, decision.attempt.id, {
                status: 'unknown',
                resolvedAt: deps.now(),
                resolutionSource: decision.attempt.status === 'sending'
                    ? 'stale_send_attempt'
                    : 'uncertain_send_attempt',
                lastErrorCode: decision.attempt.status === 'sending'
                    ? 'STALE_SENDING'
                    : 'SMTP_OUTCOME_UNKNOWN',
            });
            throw makeUnknownError();
        }

        let sendResult;
        try {
            sendResult = await send({ wireMessageId: decision.attempt.wireMessageId });
            if (isAmbiguousSendResult(sendResult)) {
                const ambiguousError = new Error('SMTP returned a partial or pending recipient result');
                ambiguousError.smtpOutcome = 'unknown';
                ambiguousError.code = 'SMTP_OUTCOME_UNKNOWN';
                throw ambiguousError;
            }
        } catch (error) {
            const nextStatus = isKnownPreAcceptanceError(error) ? 'failed_retryable' : 'unknown';
            try {
                await updateAttemptState(deps, decision.attempt.id, {
                    status: nextStatus,
                    resolvedAt: nextStatus === 'unknown' ? deps.now() : null,
                    resolutionSource: nextStatus === 'unknown' ? 'smtp_outcome_unknown' : 'smtp_rejected_before_acceptance',
                    lastErrorCode: safeErrorCode(error),
                });
            } catch (stateError) {
                deps.logger.error?.(JSON.stringify({
                    event: 'outbound_send_attempt_state_persist_failed',
                    operation: operationType,
                    accountId: Number(accountId),
                    attemptId: opaqueIdentifier(decision.attempt.id),
                    errorCode: safeErrorCode(stateError),
                }));
            }
            if (nextStatus === 'unknown') throw makeUnknownError();
            throw error;
        }

        try {
            return await finalizeAttempt({
                deps,
                attempt: decision.attempt,
                sendResult,
                context,
                findExistingOutgoing,
                finalizeSend,
            });
        } catch (error) {
            try {
                await updateAttemptState(deps, decision.attempt.id, {
                    status: 'unknown',
                    resolvedAt: deps.now(),
                    resolutionSource: 'local_finalization_unknown',
                    lastErrorCode: safeErrorCode(error),
                });
            } catch (stateError) {
                deps.logger.error?.(JSON.stringify({
                    event: 'outbound_send_attempt_state_persist_failed',
                    operation: operationType,
                    accountId: Number(accountId),
                    attemptId: opaqueIdentifier(decision.attempt.id),
                    errorCode: safeErrorCode(stateError),
                }));
            }
            if (error instanceof OutboundSendError && error.code === OUTBOUND_SEND_CODES.UNKNOWN) {
                throw error;
            }
            throw makeUnknownError();
        }
    } finally {
        await lock.release();
    }
}

async function recoverStaleOutboundSendAttempts({
    olderThanMs = DEFAULT_STALE_AFTER_MS,
    limit = 100,
    apply = false,
    findExistingOutgoing,
    finalizeSend,
    dependencies = {},
} = {}) {
    const deps = resolveDependencies(dependencies);
    if (!deps.OutboundSendAttempt) throw new Error('OutboundSendAttempt model is required');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Recovery limit must be 1..1000');

    const cutoff = new Date(deps.now().getTime() - Math.max(0, Number(olderThanMs) || DEFAULT_STALE_AFTER_MS));
    const attempts = await deps.OutboundSendAttempt.findAll({
        where: {
            status: 'sending',
            updatedAt: { [Op.lt]: cutoff },
        },
        order: [['updatedAt', 'ASC']],
        limit,
    });
    const result = {
        scanned: attempts.length,
        reconciled: 0,
        markedUnknown: 0,
        skippedActive: 0,
        dryRun: !apply,
    };

    for (const attempt of attempts) {
        const lock = await deps.tryAcquireAdvisoryLock(
            deps.outboundSendLockSequelize,
            outboundLockName(attempt.idempotencyKey),
        );
        if (!lock?.acquired) {
            result.skippedActive += 1;
            continue;
        }

        try {
            const recoveryContext = buildRecoveryContext(attempt);
            const existingEmail = recoveryContext && typeof findExistingOutgoing === 'function'
                ? await findExistingOutgoing({ attempt, context: recoveryContext, transaction: null, reconciliation: true })
                : null;
            if (!apply) {
                if (existingEmail) result.reconciled += 1;
                else result.markedUnknown += 1;
                continue;
            }

            await runTransaction(deps, async transaction => {
                const lockedAttempt = await findAttemptById(deps, attempt.id, transaction, true);
                if (!lockedAttempt || lockedAttempt.status !== 'sending') return;

                const recoveryContext = buildRecoveryContext(lockedAttempt);
                const currentExistingEmail = recoveryContext && typeof findExistingOutgoing === 'function'
                    ? await findExistingOutgoing({ attempt: lockedAttempt, context: recoveryContext, transaction, reconciliation: true })
                    : null;
                if (currentExistingEmail && typeof finalizeSend === 'function') {
                    const finalized = await finalizeSend({
                        attempt: lockedAttempt,
                        sendResult: buildReplaySendResult(lockedAttempt, currentExistingEmail),
                        existingEmail: currentExistingEmail,
                        context: recoveryContext,
                        transaction,
                        reconciliation: true,
                    });
                    const outgoingEmail = finalized?.outgoingEmail || currentExistingEmail;
                    await lockedAttempt.update({
                        status: 'reconciled',
                        outgoingEmailId: outgoingEmail.id,
                        resolvedAt: deps.now(),
                        resolutionSource: 'wire_message_reconciliation',
                        lastErrorCode: null,
                    }, { transaction });
                    result.reconciled += 1;
                } else {
                    await lockedAttempt.update({
                        status: 'unknown',
                        resolvedAt: deps.now(),
                        resolutionSource: 'stale_send_recovery',
                        lastErrorCode: 'STALE_SENDING',
                    }, { transaction });
                    result.markedUnknown += 1;
                }
            });
        } finally {
            await lock.release();
        }
    }

    return result;
}

module.exports = {
    DEFAULT_STALE_AFTER_MS,
    OUTBOUND_SEND_CODES,
    OutboundSendError,
    buildRequestFingerprint,
    executeOutboundSend,
    recoverStaleOutboundSendAttempts,
    _internal: {
        createWireMessageId,
        isSameAttemptScope,
    },
};
