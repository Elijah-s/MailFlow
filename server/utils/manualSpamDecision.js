const { literal, Op } = require('sequelize');
const { isTerminalReplyProcessStatus } = require('./replyProcessing');
const { PROCESSING_EVENT_TYPES } = require('./processingEvents');
// Shared spam-folder vocabulary. `广告` covers Chinese ad folders such as `广告邮件`;
// `bulk` and `quarantine` cover provider folders used for marketing and quarantine.
const SPAM_FOLDER_KEYWORDS = ['垃圾', 'spam', 'junk', '广告', 'bulk', 'quarantine'];

function isSpamFolder(folder) {
    const lower = String(folder || '').toLowerCase();
    return SPAM_FOLDER_KEYWORDS.some(keyword => lower.includes(keyword));
}

// Sequelize where fragment matching every spam-folder keyword case-insensitively.
function buildSpamFolderWhere() {
    return {
        [Op.or]: SPAM_FOLDER_KEYWORDS.map(keyword => ({ [Op.iLike]: `%${keyword}%` })),
    };
}

async function manualHandlingEventType({ category, handlingStatus }, emailId, transaction, sequelize) {
    if (category === 'spam') return PROCESSING_EVENT_TYPES.MARKED_SPAM;
    if (isTerminalReplyProcessStatus(handlingStatus)) return PROCESSING_EVENT_TYPES.HANDLED_INFERRED;
    if (handlingStatus !== undefined) {
        return PROCESSING_EVENT_TYPES.REOPENED;
    }
    if (category !== undefined && await hasManualSpamDecision(emailId, transaction, sequelize)) {
        // Reclassification removes the spam decision without reopening a closed business workflow.
        return PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM;
    }
    return null;
}

async function withLockedEmailWorkflow(emailId, callback, options = {}) {
    const { Email, sequelize } = require('../models');
    const { findOperationalEmailByPk } = require('../services/mailAccountLifecycleService');
    const { lockAuthorizationStateShared } = require('../authorization/personnelAuthorizationService/shared');
    const { verifyActorPermissionsInTransaction } = require('../authorization/authorizationService');
    const acquireSharedAuthzLock = options.acquireSharedAuthzLock !== false;
    const requiredPermissions = Array.isArray(options.requiredPermissions)
        ? options.requiredPermissions.filter(Boolean)
        : [];
    return sequelize.transaction(async transaction => {
        if (acquireSharedAuthzLock) {
            await lockAuthorizationStateShared(transaction, sequelize);
        }
        let actorAuth = null;
        if (requiredPermissions.length > 0) {
            const verify = options.verifyActorPermissions || verifyActorPermissionsInTransaction;
            actorAuth = await verify(options.actorUserId, requiredPermissions, { transaction });
        }
        const email = await findOperationalEmailByPk(emailId, {
            transaction, lock: { level: transaction.LOCK.UPDATE, of: Email },
        });
        if (!email) throw new Error('MANUAL_EMAIL_NOT_FOUND');
        return callback(email, transaction, actorAuth);
    });
}

// Only explicit human workflow facts have authority over automatic classification.
// State-inference backfills and actor-null AI events are not human decisions.
function manualSpamDecisionSql(emailId) {
    return `COALESCE((
        SELECT CASE
            WHEN decision."eventType" = 'marked_spam' THEN COALESCE(decision.metadata->>'category', 'spam') = 'spam'
            WHEN decision."eventType" = 'handled_inferred' THEN
                decision.metadata->>'category' = 'spam' AND decision.metadata->>'handlingStatus' = 'on_hold'
            ELSE FALSE
        END
        FROM "EmailProcessingEvents" decision
        WHERE decision."emailId" = ${emailId} AND decision."actorUserId" IS NOT NULL
            AND decision.metadata->>'source' IN
                ('close_api', 'ticket_patch', 'manual_email_patch', 'manual_status_sync', 'backfill_ticket_notes')
            AND decision."eventType" IN
                ('marked_spam', 'handled_inferred', 'closed_duplicate', 'closed_no_reply', 'reopened', 'restored_from_spam')
        ORDER BY decision."eventAt" DESC, decision.id DESC
        LIMIT 1
    ), FALSE)`;
}

function automaticSpamEligibility() {
    return literal(`NOT (${manualSpamDecisionSql('"Email"."id"')})`);
}

async function hasManualSpamDecision(emailId, transaction, sequelize) {
    const [rows] = await sequelize.query(`SELECT ${manualSpamDecisionSql('$1')} AS "protected"`, {
        bind: [emailId], transaction,
    });
    return rows[0].protected;
}

// Any agent action (assign, reply, forward, status or category change, reopen) means a person is
// handling the email; automatic spam closing must not override that work (2026-11-06 incident).
async function hasHumanHandling(emailId, transaction, sequelize) {
    const [rows] = await sequelize.query(
        'SELECT EXISTS (SELECT 1 FROM "EmailProcessingEvents" WHERE "emailId" = $1 AND "actorUserId" IS NOT NULL) AS "handled"',
        { bind: [emailId], transaction },
    );
    return rows[0]?.handled === true;
}

module.exports = { automaticSpamEligibility, hasManualSpamDecision, hasHumanHandling, withLockedEmailWorkflow, manualHandlingEventType, isSpamFolder, buildSpamFolderWhere, SPAM_FOLDER_KEYWORDS };
