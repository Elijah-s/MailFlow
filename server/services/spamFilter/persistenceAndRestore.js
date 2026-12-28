const { Email, MailAccount, EmailTicket, sequelize } = require('../../models');
const spamTicketVisibility = require('../../utils/spamTicketVisibility');
const processingEvents = require('../../utils/processingEvents');
const { PROCESSING_EVENT_TYPES } = processingEvents;
// Late-bound wrapper: the module is a long-lived singleton and test suites patch its exports.
const recordProcessingEventsForEmail = (...args) => processingEvents.recordProcessingEventsForEmail(...args);
const {
    hasHumanHandling,
    hasManualSpamDecision,
    isSpamFolder,
} = require('../../utils/manualSpamDecision');
const {
    buildRestoreFromSpamPatch,
    shouldApplyRestoredCategoryToTickets,
} = require('../../utils/spamRestoreState');
const { assertMailAccountOperational } = require('../mailAccountLifecycleService');
const botNotificationEventService = require('../botNotification/eventService');
const botNotificationSavepoint = require('../botNotification/savepoint');
const {
    HIGH_CONFIDENCE_THRESHOLD,
    RESTORE_REVIEW_THRESHOLD,
    SPAM_MAX_FAILURES,
    SPAM_RETRY_BACKOFF_MS,
    RESTORE_NOTE_HIGH,
    RESTORE_NOTE_REVIEW,
    getInboxFolder,
} = require('./configAndQueue');

/**
 * Owner decision A: a legitimate verdict at or above 0.8 is restored as before; 0.5 up to
 * 0.8 is restored for agent confirmation. Below 0.5, or a spam verdict, keeps the old path.
 */
function classifySpamAnalysis(analysisResult) {
    if (analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
        return { restore: true, restoreReview: false };
    }
    if (analysisResult.isLegitimate && analysisResult.confidence >= RESTORE_REVIEW_THRESHOLD) {
        return { restore: true, restoreReview: true };
    }
    return { restore: false, restoreReview: false };
}

/**
 * Restore options for both auto-restore bands. The review band stores `restoreReview: true`
 * inside spamAnalysisResult for the API/UI and records a distinct processing source so the
 * restored email appears in the inbox exactly like a high-confidence restore.
 */
function buildRestoreOptions(analysisResult, account, { restoreReview }) {
    return {
        inboxFolder: getInboxFolder(account),
        note: restoreReview ? RESTORE_NOTE_REVIEW(analysisResult.confidence) : RESTORE_NOTE_HIGH(analysisResult.confidence),
        emailPatch: {
            spamAnalyzed: true,
            spamAnalysisResult: restoreReview
                ? { ...analysisResult, restoreReview: true }
                : analysisResult,
        },
        expectedSpamAnalyzed: false,
        processingSource: restoreReview ? 'spam_filter_review' : 'spam_filter',
        ...(restoreReview ? { restoreReview: true } : {}),
    };
}

function isLegitimateVerdict(result) {
    const value = result?.isLegitimate;
    return value === true || value === 'true';
}

/**
 * Spam-log label from the current folder and the stored verdict (requirement 5):
 * 已救回 once a confident verdict has left every spam folder, 待确认 for a review-band (0.5-0.8)
 * restore that the agent still has to confirm, 确认垃圾 for spam verdicts and 未救回 for everything else.
 */
function buildRestoreSpamLogEntry(email) {
    const result = email?.spamAnalysisResult || {};
    const legitimate = isLegitimateVerdict(result);
    const stillInSpam = isSpamFolder(String(email?.folder || ''));
    let action = '未救回';
    if (legitimate && !stillInSpam) action = result.restoreReview === true ? '待确认' : '已救回';
    else if (!legitimate) action = '确认垃圾';
    return { legitimate, action };
}

/**
 * A failed analysis counts against the email. At SPAM_MAX_FAILURES the email is paused for
 * SPAM_RETRY_BACKOFF_MS and exactly one structured alert line is written, with ids and a
 * failure kind only, never response text. A successful analysis resets both fields.
 */
async function recordSpamAnalysisFailure(email, failure) {
    const failureKind = failure?.failureKind || failure?.reasonCode || 'processing_error';
    const now = new Date();
    try {
        const outcome = await sequelize.transaction(async transaction => {
            const [rows] = await sequelize.query(
                'UPDATE "Emails" SET "spamFailureCount" = "spamFailureCount" + 1 '
                + 'WHERE "id" = :id RETURNING "spamFailureCount"',
                { replacements: { id: email.id }, type: sequelize.QueryTypes.SELECT, transaction },
            );
            const failureCount = Number(Array.isArray(rows) ? rows[0]?.spamFailureCount : rows?.spamFailureCount) || 0;
            const reachedLimit = failureCount >= SPAM_MAX_FAILURES;
            if (reachedLimit) {
                await sequelize.query(
                    'UPDATE "Emails" SET "spamRetryAfter" = :retryAfter WHERE "id" = :id',
                    {
                        replacements: { id: email.id, retryAfter: new Date(now.getTime() + SPAM_RETRY_BACKOFF_MS) },
                        transaction,
                    },
                );
            }
            return { failureCount, reachedLimit };
        });
        if (outcome.reachedLimit) {
            console.log(`[Spam Filter] ALERT email=${email.id} failures=${outcome.failureCount} kind=${failureKind}`);
        }
        return outcome;
    } catch (error) {
        console.error(`[Spam Filter] Error recording failure for email ${email.id}:`, error.message);
        return null;
    }
}

async function loadLockedOperationalEmail(emailId, transaction) {
    const lockedEmail = await Email.findByPk(emailId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
    });
    if (!lockedEmail) throw new Error('SPAM_EMAIL_NOT_FOUND');

    const account = await MailAccount.findByPk(lockedEmail.accountId, {
        transaction,
        lock: transaction.LOCK.SHARE,
    });
    assertMailAccountOperational(account);
    return lockedEmail;
}

async function markEmailAsSpamAndHideTicketsInTransaction(email, { note, now = new Date() } = {}, transaction) {
    await email.update({
        category: 'spam',
        handlingStatus: 'on_hold',
        isReplied: true,
        status: 'resolved',
    }, { transaction });

    const result = await spamTicketVisibility.hideTicketsForSpam({
        emailId: email.id,
        now,
        note,
        transaction,
    });

    await recordProcessingEventsForEmail({
        emailId: email.id,
        actorUserId: null,
        eventType: PROCESSING_EVENT_TYPES.MARKED_SPAM,
        eventAt: now,
        metadata: {
            source: 'spam_filter',
            note: note || null,
        },
        transaction,
    });

    return result;
}

async function persistSpamAnalysisResult(email, analysisResult, { note, now = new Date() } = {}) {
    return sequelize.transaction(async transaction => {
        const lockedEmail = await loadLockedOperationalEmail(email.id, transaction);
        if (lockedEmail.spamAnalyzed === true) {
            return { skipped: true, markedSpam: false };
        }
        if (await hasManualSpamDecision(lockedEmail.id, transaction, sequelize)) {
            return { skipped: true, markedSpam: false };
        }

        // A completed analysis ends any failure streak in the same write.
        await lockedEmail.update({
            spamAnalyzed: true,
            spamAnalysisResult: analysisResult,
            spamFailureCount: 0,
            spamRetryAfter: null,
        }, { transaction });

        if (!analysisResult.isLegitimate && analysisResult.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
            // The verdict is recorded, but an email an agent is already handling stays with the agent.
            if (await hasHumanHandling(lockedEmail.id, transaction, sequelize)) {
                console.log(`[Spam Filter] Kept agent-handled email open emailId=${lockedEmail.id}`);
                return { skipped: false, markedSpam: false, humanHandled: true };
            }
            await markEmailAsSpamAndHideTicketsInTransaction(lockedEmail, {
                note,
                now,
            }, transaction);
            return { skipped: false, markedSpam: true };
        }

        return { skipped: false, markedSpam: false };
    });
}

async function restoreLegitimateEmailToInbox(email, inboxFolder, options = {}, deps = {}) {
    const {
        note,
        now = new Date(),
        emailPatch = {},
        expectedSpamAnalyzed,
        restoredCategory = null,
        processingSource = 'spam_filter',
        restoreReview = false,
        ticketCategory = null,
    } = options;
    const models = deps.models || { Email, MailAccount, EmailTicket };
    const sequelizeInstance = deps.sequelize || sequelize;
    const eventService = deps.eventService || botNotificationEventService;
    const savepointService = deps.savepointService || botNotificationSavepoint;

    return sequelizeInstance.transaction(async transaction => {
        const lockedEmail = await models.Email.findByPk(email.id, {
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        if (!lockedEmail) throw new Error('SPAM_RESTORE_EMAIL_NOT_FOUND');
        if (await hasManualSpamDecision(lockedEmail.id, transaction, sequelizeInstance)) {
            return { restored: false, reason: 'manual_spam', ticketIds: [] };
        }

        if (!isSpamFolder(String(lockedEmail.folder || ''))) {
            // The source sync or another worker may have moved the email after AI returned.
            // Preserve the classification without touching folder, ticket, or handling state.
            if (expectedSpamAnalyzed === false && emailPatch?.spamAnalyzed === true) {
                const analysisPatch = { spamAnalyzed: true };
                if (Object.prototype.hasOwnProperty.call(emailPatch, 'spamAnalysisResult')) {
                    analysisPatch.spamAnalysisResult = emailPatch.spamAnalysisResult;
                }
                await lockedEmail.update(analysisPatch, { transaction });
            }
            return { restored: false, reason: 'not_in_spam', ticketIds: [] };
        }
        if (expectedSpamAnalyzed !== undefined && lockedEmail.spamAnalyzed !== expectedSpamAnalyzed) {
            return { restored: false, reason: 'already_analyzed', ticketIds: [] };
        }

        const account = await models.MailAccount.findByPk(lockedEmail.accountId, {
            transaction,
            lock: transaction.LOCK.SHARE,
        });
        assertMailAccountOperational(account);

        const preRestoreState = {
            category: lockedEmail.category,
            handlingStatus: lockedEmail.handlingStatus,
            isReplied: lockedEmail.isReplied,
            status: lockedEmail.status,
        };
        const patch = {
            ...emailPatch,
            ...buildRestoreFromSpamPatch(preRestoreState, { inboxFolder, restoredCategory }),
        };
        await lockedEmail.update(patch, { transaction });

        const result = await spamTicketVisibility.restoreTicketsFromSpam({
            emailId: lockedEmail.id,
            receivedAt: lockedEmail.receivedAt || now,
            now,
            note,
            transaction,
        });

        await recordProcessingEventsForEmail({
            emailId: lockedEmail.id,
            actorUserId: null,
            eventType: PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
            eventAt: now,
            metadata: {
                source: processingSource,
                inboxFolder,
                note: note || null,
                ...(restoreReview ? { restoreReview: true } : {}),
            },
            transaction,
        });

        if (ticketCategory && shouldApplyRestoredCategoryToTickets(preRestoreState, result)) {
            await models.EmailTicket.update(
                { category: ticketCategory },
                { where: { id: result.ticketIds }, transaction },
            );
        }

        const notificationResult = await savepointService.runNotificationSavepoint({
            transaction,
            operation: 'spam_restore',
            emailId: lockedEmail.id,
            accountId: lockedEmail.accountId,
            sequelize: sequelizeInstance,
            callback: notificationTransaction => eventService.recordInboxEntry({
                emailId: lockedEmail.id,
                accountId: lockedEmail.accountId,
                entryType: 'restored_from_spam',
                transaction: notificationTransaction,
            }),
        });

        return { ...result, restored: true, notificationResult };
    });
}

module.exports = {
    classifySpamAnalysis,
    buildRestoreOptions,
    buildRestoreSpamLogEntry,
    recordSpamAnalysisFailure,
    persistSpamAnalysisResult,
    restoreLegitimateEmailToInbox,
};
