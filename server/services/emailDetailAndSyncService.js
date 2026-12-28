const fs = require('fs');
const path = require('path');
const { Op } = require('sequelize');
const {
    Email,
    EmailTicket,
    sequelize,
} = require('../models');
const {
    deriveIsRepliedFromHandlingStatus,
    isTerminalReplyProcessStatus,
} = require('../utils/replyProcessing');
const { withLockedEmailWorkflow } = require('../utils/manualSpamDecision');
const { buildHasNotesAttribute } = require('./emailSearchService');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');

const EMAIL_LIST_ATTRIBUTES = [
    'id',
    'messageId',
    'accountId',
    'folder',
    'from',
    'fromName',
    'to',
    'subject',
    'preview',
    'receivedAt',
    'isRead',
    'hasAttachment',
    'status',
    'direction',
    'category',
    'assignedTo',
    'isReplied',
    'handlingStatus',
    'isForwarded',
    'disputeInfo',
    'notes',
    'createdAt',
    'updatedAt',
];

function buildEmailListAttributes() {
    return [
        ...EMAIL_LIST_ATTRIBUTES,
        buildHasNotesAttribute(sequelize),
    ];
}

function getUploadsFilenameFromPath(value) {
    const input = String(value || '');
    const match = input.match(/\/(?:api\/)?uploads\/([^?#]+)/);
    return match?.[1] ? path.basename(decodeURIComponent(match[1])) : null;
}

async function serializeEmailWithAttachmentCacheStatus(emailInstance) {
    const email = emailInstance?.toJSON ? emailInstance.toJSON() : emailInstance;
    const attachments = Array.isArray(email?.attachments) ? email.attachments : [];

    const present = new Map();
    const filenames = [...new Set(attachments.map(att => getUploadsFilenameFromPath(att?.path)).filter(Boolean))];
    for (let offset=0; offset<filenames.length; offset+=8) {
        await Promise.all(filenames.slice(offset,offset+8).map(async filename => {
            const cached = await fs.promises.access(path.join(UPLOADS_DIR, filename)).then(() => true, () => false);
            present.set(filename,cached);
        }));
    }
    const enriched = attachments.map(att => ({ ...att, cached:present.get(getUploadsFilenameFromPath(att?.path)) === true }));
    const presentCount = enriched.filter((att) => att?.cached).length;
    const totalCount = enriched.length;
    const missingCount = totalCount - presentCount;
    const cachedAll = totalCount > 0 && missingCount === 0;
    const needsFetch = Boolean(email?.hasAttachment) && !cachedAll;

    return {
        ...email,
        attachments: enriched,
        attachmentsCached: cachedAll,
        attachmentsPresentCount: presentCount,
        attachmentsMissingCount: missingCount,
        attachmentsTotalCount: totalCount,
        attachmentsNeedsFetch: needsFetch,
    };
}

async function syncEmailCategoryAndStatusToTickets({
    emailId,
    category,
    status,
    actorUserId,
    requiredPermissions = [],
    recordManualHandlingEvent,
}) {
    const existingEmail = await Email.findByPk(emailId);
    if (!existingEmail) {
        return null;
    }

    const affectedRows = await withLockedEmailWorkflow(existingEmail.id, async (email, transaction) => {
        // First, update the Email record itself to persist the values
        const emailUpdateData = {};
        if (category !== undefined) emailUpdateData.category = category;
        if (status !== undefined) emailUpdateData.handlingStatus = status;
        if (status !== undefined) emailUpdateData.isReplied = deriveIsRepliedFromHandlingStatus(status);

        // If a terminal handling status is set, also mark the email as resolved/replied
        if (isTerminalReplyProcessStatus(status)) {
            emailUpdateData.status = 'resolved';
        }

        if (Object.keys(emailUpdateData).length > 0) {
            await email.update(emailUpdateData, { transaction });
            console.log(`[API] Updated email #${email.id} with:`, emailUpdateData);
        }

        // Then, update associated tickets with category and status
        const ticketUpdateData = {};
        // Tickets currently store "category" (问题类型) but do not have "handlingStatus".
        // Keep the ticket workflow status (open/in_progress/resolved/closed) independent.
        if (category !== undefined) ticketUpdateData.category = category;

        let updatedCount = 0;
        if (Object.keys(ticketUpdateData).length > 0) {
            const result = await EmailTicket.update(
                ticketUpdateData,
                { where: { emailId: email.id }, transaction }
            );
            updatedCount = result[0] || 0;
        }

        // Keep ticket workflow aligned when user marks terminal handling status from mail center.
        if (status === 'on_hold') {
            await EmailTicket.update(
                { status: 'closed', closedAt: sequelize.literal('COALESCE("closedAt", NOW())') },
                { where: { emailId: email.id, status: { [Op.ne]: 'closed' } }, transaction }
            );
        } else if (status === 'replied_closed' || status === 'replied_followup') {
            await EmailTicket.update(
                { status: 'resolved', resolvedAt: sequelize.literal('COALESCE("resolvedAt", NOW())') },
                { where: { emailId: email.id, status: { [Op.in]: ['open', 'in_progress'] } }, transaction }
            );
        }

        await recordManualHandlingEvent({
            email,
            actorUserId,
            handlingStatus: status,
            category,
            source: 'manual_status_sync',
            transaction,
        });
        return updatedCount;
    }, {
        acquireSharedAuthzLock: true,
        actorUserId,
        requiredPermissions,
    });

    return { email: existingEmail, affectedRows };
}

module.exports = {
    buildEmailListAttributes,
    serializeEmailWithAttachmentCacheStatus,
    syncEmailCategoryAndStatusToTickets,
};
