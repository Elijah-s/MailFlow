const { Email, EmailTicket, MailAccount } = require('../models');
const emailSender = require('./emailSender');
const { PROCESSING_EVENT_TYPES, recordProcessingEvents } = require('../utils/processingEvents');
const { buildManualOutgoingRecipientFields } = require('../utils/outgoingRecipients');

function stripHtmlTags(html) {
    if (!html) return '';
    return String(html)
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeReferences(value) {
    if (!value) return [];
    const raw = Array.isArray(value) ? value.join(' ') : String(value);
    return raw
        .split(/[\s,]+/)
        .map(item => item.trim())
        .filter(Boolean);
}

function buildReplyReferences(originalEmail) {
    return Array.from(new Set([
        ...normalizeReferences(originalEmail?.rfcReferences),
        ...normalizeReferences(originalEmail?.messageId),
    ])).join(' ') || null;
}

function normalizeBccList(bcc) {
    if (Array.isArray(bcc)) {
        return bcc.map(item => String(item || '').trim()).filter(Boolean);
    }
    if (!bcc) return [];
    return String(bcc)
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

function buildReplySubject(originalEmail, subject) {
    if (subject && String(subject).trim()) return String(subject).trim();
    const originalSubject = String(originalEmail?.subject || '').trim();
    return /^re:/i.test(originalSubject) ? originalSubject : `Re: ${originalSubject}`;
}

async function resolveOriginalEmail({ originalEmail, emailId }) {
    if (originalEmail) return originalEmail;
    if (!emailId) return null;
    return Email.findByPk(emailId, {
        include: [{ model: MailAccount }],
    });
}

async function resolveAccount(originalEmail, account) {
    if (account) return account;
    if (originalEmail?.MailAccount) return originalEmail.MailAccount;
    if (!originalEmail?.accountId) return null;
    return MailAccount.findByPk(originalEmail.accountId);
}

function buildOriginalEmailReplyUpdates() {
    // Sending a reply is a communication action, not a classification/closure action.
    // Terminal handlingStatus values are set only by the explicit category/status submit flow.
    return { status: 'resolved', isReplied: true };
}

async function syncReplyToTickets({ originalEmail, sentEmail, actorUserId, source }) {
    try {
        const resolvedAt = sentEmail.sentAt || sentEmail.receivedAt || new Date();
        const tickets = await EmailTicket.findAll({ where: { emailId: originalEmail.id } });

        if (tickets.length > 0) {
            await recordProcessingEvents({
                emailId: originalEmail.id,
                ticketIds: tickets.map(ticket => ticket.id),
                actorUserId,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: resolvedAt,
                metadata: {
                    outgoingEmailId: sentEmail.id,
                    messageId: sentEmail.messageId,
                    source,
                },
            });
        }
    } catch (err) {
        console.error('[ReplyService] Failed to sync reply to tickets:', err?.message || err);
    }
}

async function sendReplyAndPersist({
    emailId,
    originalEmail,
    account,
    content,
    isHtml = false,
    attachments = [],
    bcc = [],
    subject,
    actorUserId = null,
    source = 'reply_api',
} = {}) {
    const resolvedOriginalEmail = await resolveOriginalEmail({ originalEmail, emailId });
    if (!resolvedOriginalEmail) {
        const err = new Error('Original email not found');
        err.status = 404;
        throw err;
    }

    const resolvedAccount = await resolveAccount(resolvedOriginalEmail, account);
    if (!resolvedAccount) {
        const err = new Error('Mail account not found');
        err.status = 404;
        throw err;
    }

    const bccList = normalizeBccList(bcc);
    const emailSubject = buildReplySubject(resolvedOriginalEmail, subject);
    const sendResult = await emailSender.sendReply({
        account: resolvedAccount,
        originalEmail: resolvedOriginalEmail,
        content,
        isHtml,
        attachments,
        bcc: bccList,
        subject: emailSubject,
    });

    const now = new Date();
    const sentEmail = await Email.create({
        messageId: sendResult.messageId,
        accountId: resolvedAccount.id,
        folder: '已发送',
        from: resolvedAccount.email,
        fromName: resolvedAccount.email.split('@')[0],
        ...buildManualOutgoingRecipientFields({
            to: resolvedOriginalEmail.from,
            bcc: bccList.join(','),
        }),
        subject: emailSubject,
        body: content,
        htmlBody: isHtml ? content : null,
        preview: stripHtmlTags(content).substring(0, 200),
        receivedAt: now,
        sentAt: now,
        isRead: true,
        hasAttachment: false,
        status: 'resolved',
        direction: 'outgoing',
        replyTo: resolvedOriginalEmail.id,
        sentBy: actorUserId,
        rfcInReplyTo: resolvedOriginalEmail.messageId || null,
        rfcReferences: buildReplyReferences(resolvedOriginalEmail),
    });

    await resolvedOriginalEmail.update(buildOriginalEmailReplyUpdates());

    await syncReplyToTickets({
        originalEmail: resolvedOriginalEmail,
        sentEmail,
        actorUserId,
        source,
    });

    return { sendResult, sentEmail };
}

module.exports = {
    buildReplyReferences,
    buildOriginalEmailReplyUpdates,
    sendReplyAndPersist,
};
