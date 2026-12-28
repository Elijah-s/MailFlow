const { Email, EmailInlineImageRef, EmailTicket, MailAccount, sequelize } = require('../models');
const { Op } = require('sequelize');
const { extractReferencedMailInlineRefIds } = require('./mailInlineImageHtml');
const emailSender = require('./emailSender');
const { PROCESSING_EVENT_TYPES, recordProcessingEvents } = require('../utils/processingEvents');
const { lockAuthorizationStateShared } = require('../authorization/personnelAuthorizationService/shared');
const { buildManualOutgoingRecipientFields } = require('../utils/outgoingRecipients');
const { isSentFolder } = require('../utils/sentFolders');
const {
    OUTBOUND_SEND_CODES,
    OutboundSendError,
    buildRequestFingerprint,
    executeOutboundSend,
} = require('./outboundSendService');
const {
    closeTrustedReplyAttachments,
    resolveReplyAttachments,
} = require('./replyAttachmentService');
const {
    ACCOUNT_LIFECYCLE_CODES,
    MailAccountLifecycleError,
    findOperationalAccountByPk,
} = require('./mailAccountLifecycleService');

const OUTBOUND_SENT_COPY_WINDOW_MS = 5 * 60 * 1000;
const MAX_COMPOSE_RECIPIENTS = 20;
const MAX_COMPOSE_SUBJECT_LENGTH = 255;
const SIMPLE_EMAIL_REGEX = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+$/;

class ComposeValidationError extends Error {
    constructor(message, code = 'COMPOSE_VALIDATION_FAILED', status = 400) {
        super(message);
        this.name = 'ComposeValidationError';
        this.status = status;
        this.code = code;
    }
}

function parseRecipientList(input, fieldLabel) {
    if (input === undefined || input === null || input === '') return [];
    const items = Array.isArray(input)
        ? input
        : typeof input === 'string'
            ? input.split(/[;,]/)
            : null;
    if (!items) {
        throw new ComposeValidationError(`${fieldLabel}格式无效`);
    }
    const seen = new Set();
    const addresses = [];
    for (const rawItem of items) {
        if (typeof rawItem !== 'string') {
            throw new ComposeValidationError(`${fieldLabel}格式无效`);
        }
        if (/[\r\n]/.test(rawItem)) {
            throw new ComposeValidationError(`${fieldLabel}包含非法换行字符`);
        }
        const trimmed = rawItem.trim();
        if (!trimmed) continue;
        // Extract bare address if user typed "Name <user@domain.com>"
        const angleMatch = trimmed.match(/<([^<>]+)>$/);
        const bare = (angleMatch ? angleMatch[1] : trimmed).trim();
        if (!SIMPLE_EMAIL_REGEX.test(bare) || bare.length > 254) {
            throw new ComposeValidationError(`${fieldLabel}包含无效邮箱地址：${trimmed.slice(0, 80)}`);
        }
        const key = bare.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            addresses.push(bare);
        }
    }
    return addresses;
}

function validateComposePayload({ to, cc = [], bcc = [], subject, content, isHtml = false } = {}) {
    const toList = parseRecipientList(to, '收件人');
    const ccList = parseRecipientList(cc, '抄送');
    const bccList = parseRecipientList(bcc, '密送');
    if (toList.length === 0) {
        throw new ComposeValidationError('请至少填写一个有效的收件人邮箱');
    }
    const totalRecipients = toList.length + ccList.length + bccList.length;
    if (totalRecipients > MAX_COMPOSE_RECIPIENTS) {
        throw new ComposeValidationError(`单封邮件收件人总数（含抄送、密送）不能超过 ${MAX_COMPOSE_RECIPIENTS} 个`);
    }
    if (typeof subject !== 'string' || /[\r\n]/.test(subject)) {
        throw new ComposeValidationError('邮件主题格式无效');
    }
    const cleanSubject = subject.trim();
    if (!cleanSubject) {
        throw new ComposeValidationError('请填写邮件主题');
    }
    if (cleanSubject.length > MAX_COMPOSE_SUBJECT_LENGTH) {
        throw new ComposeValidationError(`邮件主题不能超过 ${MAX_COMPOSE_SUBJECT_LENGTH} 个字符`);
    }
    if (typeof content !== 'string') {
        throw new ComposeValidationError('邮件正文格式无效');
    }
    const plainCheck = isHtml ? stripHtmlTags(content) : content.trim();
    const hasInlineImage = isHtml && /<img\b/i.test(content);
    if (!plainCheck && !hasInlineImage) {
        throw new ComposeValidationError('请填写邮件正文内容');
    }
    return {
        toList,
        ccList,
        bccList,
        subject: cleanSubject,
        content,
        isHtml: Boolean(isHtml),
    };
}

const {
    stripHtmlForPreview,
    normalizePlainPreview,
} = require('../utils/htmlText');

function stripHtmlTags(html) {
    return stripHtmlForPreview(html);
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
    const accountId = account?.id || originalEmail?.MailAccount?.id || originalEmail?.accountId;
    if (!accountId) return null;
    const operationalAccount = await findOperationalAccountByPk(accountId);
    if (!operationalAccount) {
        throw new MailAccountLifecycleError(
            ACCOUNT_LIFECYCLE_CODES.REMOVED,
            '该邮箱已解除接入，无法执行此操作',
        );
    }
    return operationalAccount;
}

function buildOriginalEmailReplyUpdates() {
    // Sending a reply is a communication action, not a classification/closure action.
    // Terminal handlingStatus values are set only by the explicit category/status submit flow.
    return { status: 'resolved', isReplied: true };
}

function readValue(record, field) {
    if (typeof record?.get === 'function') return record.get(field);
    return record?.[field];
}

function normalizeMailbox(value) {
    const text = String(value || '').trim().toLowerCase();
    const angleAddress = text.match(/<([^>]+)>/);
    return (angleAddress ? angleAddress[1] : text).trim();
}

function normalizeRecipientList(value) {
    return String(value || '')
        .split(/[;,]/)
        .map(normalizeMailbox)
        .filter(Boolean)
        .sort();
}

function hasSameRecipients(left, right) {
    return JSON.stringify(normalizeRecipientList(left)) === JSON.stringify(normalizeRecipientList(right));
}

function readTimestamp(record, field) {
    const value = readValue(record, field);
    if (value === null || value === undefined || value === '') return null;
    const timestamp = new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
}

function isWithinOutboundSentCopyWindow(existingEmail, attempt) {
    const attemptCreatedAt = readTimestamp(attempt, 'createdAt');
    const existingSentAt = readTimestamp(existingEmail, 'sentAt')
        ?? readTimestamp(existingEmail, 'receivedAt');
    return attemptCreatedAt !== null
        && existingSentAt !== null
        && Math.abs(existingSentAt - attemptCreatedAt) <= OUTBOUND_SENT_COPY_WINDOW_MS;
}

function isSafeExistingOutgoingEmail(existingEmail, { attempt, context, senderEmail = null } = {}) {
    if (!existingEmail || !attempt) return false;
    if (readValue(existingEmail, 'messageId') !== attempt.wireMessageId) return false;
    if (Number(readValue(existingEmail, 'accountId')) !== Number(attempt.accountId)) return false;
    if (readValue(existingEmail, 'direction') !== 'outgoing' || !isSentFolder(readValue(existingEmail, 'folder'))) return false;

    const sendContext = context?.sendContext;
    if (!sendContext) return false;
    if (String(readValue(existingEmail, 'subject') || '').trim() !== String(sendContext.subject || '').trim()) return false;
    if (!['to', 'cc', 'bcc'].every(field => {
        if (field === 'bcc'
            && attempt.operationType === 'compose'
            && !String(readValue(existingEmail, 'bcc') || '').trim()
            && String(sendContext.bcc || '').trim()) {
            return true;
        }
        return hasSameRecipients(
            readValue(existingEmail, field),
            sendContext[field],
        );
    })) return false;
    const expectedSenderEmail = senderEmail || sendContext.senderEmail;
    if (!expectedSenderEmail
        || normalizeMailbox(readValue(existingEmail, 'from')) !== normalizeMailbox(expectedSenderEmail)) return false;
    if (!isWithinOutboundSentCopyWindow(existingEmail, attempt)) return false;
    const existingReplyTo = readValue(existingEmail, 'replyTo');
    if (attempt.operationType === 'compose' || attempt.sourceEmailId === null || attempt.sourceEmailId === undefined) {
        if (existingReplyTo !== null && existingReplyTo !== undefined) return false;
    } else if (existingReplyTo !== null
        && existingReplyTo !== undefined
        && Number(existingReplyTo) !== Number(attempt.sourceEmailId)) {
        return false;
    }
    if (readValue(existingEmail, 'sentBy') !== null
        && readValue(existingEmail, 'sentBy') !== undefined
        && context?.actorUserId !== null
        && context?.actorUserId !== undefined
        && Number(readValue(existingEmail, 'sentBy')) !== Number(context.actorUserId)) return false;
    return true;
}

async function findExistingOutgoing({ attempt, context, transaction }) {
    if (!attempt || typeof Email?.findOne !== 'function') return null;
    const existingEmail = await Email.findOne({
        where: { messageId: attempt.wireMessageId },
        transaction,
    });
    if (!existingEmail) return null;
    if (Number(readValue(existingEmail, 'accountId')) !== Number(attempt.accountId)
        || readValue(existingEmail, 'direction') !== 'outgoing'
        || !isSentFolder(readValue(existingEmail, 'folder'))) {
        throw new OutboundSendError(
            OUTBOUND_SEND_CODES.UNKNOWN,
            '发送结果尚未确认，请勿重复发送，等待系统对账',
            409,
            { status: 'unknown' },
        );
    }
    return isSafeExistingOutgoingEmail(existingEmail, { attempt, context }) ? existingEmail : null;
}

function buildOutgoingEmailAttributes({
    operationType,
    originalEmail,
    account,
    actorUserId,
    sendResult,
    subject,
    to,
    cc,
    bcc,
    isHtml,
    attachments,
    now,
} = {}) {
    const senderEmail = String(sendResult.senderEmail || '').trim();
    if (!senderEmail) throw new Error('Email sender did not return sender identity');

    const persistedContent = typeof sendResult.persistedContent === 'string'
        ? sendResult.persistedContent
        : null;
    const attachmentSummaries = (attachments || []).map(attachment => ({
        filename: attachment.filename,
        path: attachment.storedPath,
        size: attachment.size,
        contentType: attachment.contentType,
    }));
    const attributes = {
        messageId: sendResult.messageId,
        accountId: account.id,
        folder: '已发送',
        from: senderEmail,
        fromName: senderEmail.split('@')[0],
        ...buildManualOutgoingRecipientFields({
            to,
            cc: cc || null,
            bcc: bcc || null,
        }),
        subject,
        receivedAt: now,
        sentAt: now,
        isRead: true,
        status: 'resolved',
        direction: 'outgoing',
        replyTo: originalEmail ? originalEmail.id : null,
        sentBy: actorUserId,
    };

    if (operationType === 'reply' && originalEmail) {
        attributes.rfcInReplyTo = originalEmail.messageId || null;
        attributes.rfcReferences = buildReplyReferences(originalEmail);
    }
    if (persistedContent !== null) {
        const isHtmlPayload = operationType === 'forward' || isHtml;
        attributes.body = persistedContent;
        attributes.htmlBody = isHtmlPayload ? persistedContent : null;
        attributes.preview = (isHtmlPayload
            ? stripHtmlTags(persistedContent)
            : normalizePlainPreview(persistedContent)).substring(0, 200);
        attributes.hasAttachment = attachmentSummaries.length > 0;
        attributes.attachments = attachmentSummaries;
    }
    return attributes;
}

async function syncOutgoingInlineImageRefs({
    sentEmail,
    refs,
    persistenceMode,
    transaction,
} = {}) {
    if (!sentEmail?.id) return;
    if (!EmailInlineImageRef) return;

    // Case 3 (IMAP race: existing row kept without overwriting htmlBody) &
    // Case 4 (reconciliation without full persistedContent):
    // NEVER clear or overwrite existing refs.
    if (persistenceMode === 'keep_existing') {
        return;
    }

    const normalizedRefs = Array.isArray(refs) ? refs : [];
    const txOpt = transaction ? { transaction } : undefined;

    if (persistenceMode === 'replace_existing') {
        const keepRefIds = normalizedRefs.map((ref) => ref.refId).filter(Boolean);
        if (typeof EmailInlineImageRef.destroy === 'function') {
            const where = keepRefIds.length > 0
                ? { emailId: sentEmail.id, refId: { [Op.notIn]: keepRefIds } }
                : { emailId: sentEmail.id };
            await EmailInlineImageRef.destroy({ where, ...txOpt });
        }
    }

    if (normalizedRefs.length > 0 && typeof EmailInlineImageRef.bulkCreate === 'function') {
        await EmailInlineImageRef.bulkCreate(
            normalizedRefs.map((ref) => ({
                refId: ref.refId,
                emailId: sentEmail.id,
                storageVersion: ref.storageVersion || 1,
                sha256: ref.sha256,
                mimeType: ref.mimeType,
                ext: ref.ext,
                sizeBytes: ref.sizeBytes,
                width: ref.width ?? null,
                height: ref.height ?? null,
            })),
            txOpt
        );
    }

    // P2-5: Verify inside the same transaction that every /api/uploads/mail-inline/<refId>
    // present in sentEmail.htmlBody is backed by a matching owned EmailInlineImageRef row;
    // fail and roll back rather than silently ignoring conflicts.
    const persistedHtml = readValue(sentEmail, 'htmlBody');
    const referencedIds = extractReferencedMailInlineRefIds(persistedHtml);
    if (referencedIds.size > 0 && typeof EmailInlineImageRef.findAll === 'function') {
        const persistedRows = await EmailInlineImageRef.findAll({
            where: { emailId: sentEmail.id },
            attributes: ['refId', 'sha256'],
            ...txOpt,
        });
        const persistedById = new Map(
            (persistedRows || []).map((row) => [
                String(readValue(row, 'refId') || '').trim().toLowerCase(),
                String(readValue(row, 'sha256') || '').trim().toLowerCase(),
            ])
        );
        const expectedById = new Map(
            normalizedRefs.map((ref) => [
                String(ref.refId || '').trim().toLowerCase(),
                String(ref.sha256 || '').trim().toLowerCase(),
            ])
        );
        for (const refId of referencedIds) {
            const actualSha = persistedById.get(refId);
            const expectedSha = expectedById.get(refId);
            if (!actualSha || (expectedSha && actualSha !== expectedSha)) {
                throw new Error(
                    `Outbound inline image ref consistency check failed for emailId=${sentEmail.id}, refId=${refId}`
                );
            }
        }
    }
}

async function saveOutgoingEmail({
    operationType,
    originalEmail,
    account,
    actorUserId,
    sendResult,
    subject,
    to,
    cc,
    bcc,
    isHtml,
    attachments,
    attempt,
    existingEmail,
    transaction,
    reconciliation = false,
    source = 'reply_api',
} = {}) {
    if (transaction && sequelize) {
        await lockAuthorizationStateShared(transaction, sequelize);
    }

    const now = new Date();
    const attributes = buildOutgoingEmailAttributes({
        operationType,
        originalEmail,
        account,
        actorUserId,
        sendResult,
        subject,
        to,
        cc,
        bcc,
        isHtml,
        attachments,
        now,
    });

    let sentEmail = existingEmail;
    let resolutionSource = null;
    let refPersistenceMode = 'create_new';
    if (sentEmail) {
        const matchingAttempt = attempt || {
            operationType,
            wireMessageId: attributes.messageId,
            accountId: account.id,
            sourceEmailId: originalEmail ? originalEmail.id : null,
        };
        const context = {
            actorUserId,
            sendContext: { subject, to, cc, bcc, senderEmail: sendResult.senderEmail },
        };
        if (!isSafeExistingOutgoingEmail(sentEmail, {
            attempt: matchingAttempt,
            context,
            senderEmail: sendResult.senderEmail,
        })) {
            throw new OutboundSendError(
                OUTBOUND_SEND_CODES.UNKNOWN,
                '发送结果尚未确认，请勿重复发送，等待系统对账',
                409,
                { status: 'unknown' },
            );
        }
        const updates = { ...attributes };
        const hasFullPersistedContent = typeof sendResult.persistedContent === 'string';
        if (reconciliation && !hasFullPersistedContent) {
            delete updates.body;
            delete updates.htmlBody;
            delete updates.preview;
            delete updates.hasAttachment;
            delete updates.attachments;
            refPersistenceMode = 'keep_existing';
        } else {
            refPersistenceMode = hasFullPersistedContent ? 'replace_existing' : 'keep_existing';
        }
        await sentEmail.update(updates, transaction ? { transaction } : undefined);
        resolutionSource = 'wire_message_reconciliation';
    } else if (typeof Email?.findOrCreate === 'function' && transaction) {
        const [createdEmail, created] = await Email.findOrCreate({
            where: { messageId: attributes.messageId },
            defaults: attributes,
            transaction,
        });
        sentEmail = createdEmail;
        if (!created) {
            if (!isSafeExistingOutgoingEmail(sentEmail, {
                attempt: attempt || {
                    operationType,
                    wireMessageId: attributes.messageId,
                    accountId: account.id,
                    sourceEmailId: originalEmail ? originalEmail.id : null,
                },
                context: { actorUserId, sendContext: { subject, to, cc, bcc, senderEmail: sendResult.senderEmail } },
                senderEmail: sendResult.senderEmail,
            })) {
                throw new OutboundSendError(
                    OUTBOUND_SEND_CODES.UNKNOWN,
                    '发送结果尚未确认，请勿重复发送，等待系统对账',
                    409,
                    { status: 'unknown' },
                );
            }
            resolutionSource = 'wire_message_reconciliation';
            refPersistenceMode = 'keep_existing';
        } else {
            refPersistenceMode = 'create_new';
        }
    } else {
        sentEmail = await Email.create(attributes, transaction ? { transaction } : undefined);
        refPersistenceMode = 'create_new';
    }

    await syncOutgoingInlineImageRefs({
        sentEmail,
        refs: sendResult?.persistedInlineImageRefs,
        persistenceMode: refPersistenceMode,
        transaction,
    });

    if (operationType !== 'compose') {
        const sourceEmail = transaction && typeof Email?.findByPk === 'function'
            ? await Email.findByPk(originalEmail.id, {
                transaction,
                ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
            })
            : originalEmail;
        if (!sourceEmail) throw new Error('Original email disappeared before outbound finalization');

        const originalUpdates = operationType === 'reply'
            ? buildOriginalEmailReplyUpdates()
            : { isForwarded: true };
        await sourceEmail.update(originalUpdates, transaction ? { transaction } : undefined);

        await recordOutboundProcessingEvents({
            sourceEmail,
            sentEmail,
            actorUserId,
            operationType,
            source,
            // Keyed sends keep event writes strictly transactional; legacy unkeyed sends
            // keep event sync best-effort so a post-SMTP event error never aborts or rolls
            // back the atomic Emails + EmailInlineImageRefs commit.
            transaction: attempt ? transaction : null,
        });
    }

    return { outgoingEmail: sentEmail, resolutionSource };
}

function buildSendContext({ operationType, subject, to, cc = null, bcc = null, content, isHtml, attachments, senderEmail = null }) {
    return {
        operationType,
        subject,
        to,
        cc,
        bcc,
        content,
        isHtml,
        attachments,
        senderEmail,
    };
}

async function recordOutboundProcessingEvents({
    sourceEmail,
    sentEmail,
    actorUserId,
    operationType,
    source,
    transaction,
} = {}) {
    const record = async () => {
        const tickets = await EmailTicket.findAll({
            where: { emailId: sourceEmail.id },
            attributes: ['id'],
            ...(transaction ? { transaction } : {}),
            raw: true,
        });
        if (tickets.length === 0) return;

        await recordProcessingEvents({
            emailId: sourceEmail.id,
            ticketIds: tickets.map(ticket => ticket.id),
            actorUserId,
            eventType: operationType === 'reply'
                ? PROCESSING_EVENT_TYPES.REPLY_SENT
                : PROCESSING_EVENT_TYPES.FORWARD_SENT,
            eventAt: sentEmail.sentAt || sentEmail.receivedAt || new Date(),
            metadata: {
                outgoingEmailId: sentEmail.id,
                messageId: sentEmail.messageId,
                source,
            },
            ...(transaction ? { transaction } : {}),
        });
    };

    if (transaction) return record();

    // Legacy clients have no durable intent key. Preserve the historical
    // best-effort event behavior so a post-SMTP audit failure cannot invite a resend.
    try {
        await record();
    } catch (error) {
        console.error('[ReplyService] Failed to record outbound processing event:', error?.message || error);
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
    idempotencyKey = null,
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

    let trustedAttachments = [];
    try {
        trustedAttachments = resolveReplyAttachments(attachments);
        const bccList = normalizeBccList(bcc);
        const emailSubject = buildReplySubject(resolvedOriginalEmail, subject);
        await emailSender.validateReplyContent({ content, isHtml });
        if (typeof emailSender.validateOutboundPayload === 'function') {
            await emailSender.validateOutboundPayload({
                operationType: 'reply',
                account: resolvedAccount,
                originalEmail: resolvedOriginalEmail,
                content,
                isHtml,
                attachments: trustedAttachments,
                actorUserId,
            });
        }
        const requestFingerprint = buildRequestFingerprint({
            operationType: 'reply',
            actorUserId,
            accountId: resolvedAccount.id,
            sourceEmailId: resolvedOriginalEmail.id,
            recipients: { to: resolvedOriginalEmail.from, bcc: bccList },
            subject: emailSubject,
            isHtml,
            content,
            attachments: trustedAttachments,
        });
        const result = await executeOutboundSend({
            idempotencyKey,
            operationType: 'reply',
            actorUserId,
            accountId: resolvedAccount.id,
            sourceEmailId: resolvedOriginalEmail.id,
            requestFingerprint,
            send: ({ wireMessageId }) => emailSender.sendReply({
                account: resolvedAccount,
                originalEmail: resolvedOriginalEmail,
                content,
                isHtml,
                attachments: trustedAttachments,
                bcc: bccList,
                subject: emailSubject,
                messageId: wireMessageId,
                actorUserId,
            }),
            findExistingOutgoing,
            finalizeSend: options => saveOutgoingEmail({
                ...options,
                operationType: 'reply',
                originalEmail: resolvedOriginalEmail,
                account: resolvedAccount,
                actorUserId,
                subject: emailSubject,
                to: resolvedOriginalEmail.from,
                cc: null,
                bcc: bccList.join(','),
                isHtml,
                attachments: trustedAttachments,
                source,
            }),
            sendContext: buildSendContext({
                operationType: 'reply',
                subject: emailSubject,
                to: resolvedOriginalEmail.from,
                cc: null,
                bcc: bccList.join(','),
                content,
                isHtml,
                attachments: trustedAttachments,
                senderEmail: resolvedAccount.email,
            }),
        });
        return { ...result, source };
    } finally {
        closeTrustedReplyAttachments(trustedAttachments);
    }
}

async function sendForwardAndPersist({
    emailId,
    originalEmail,
    account,
    to,
    message = '',
    forwardVersion = 1,
    actorUserId = null,
    source = 'forward_api',
    idempotencyKey = null,
} = {}) {
    const normalizedTo = String(to || '').trim();
    if (!normalizedTo) {
        const err = new Error('缺少收件人邮箱地址');
        err.status = 400;
        throw err;
    }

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

    const normalizedForwardVersion = Number(forwardVersion) === 2 ? 2 : 1;
    if (typeof emailSender.validateOutboundPayload === 'function') {
        await emailSender.validateOutboundPayload({
            operationType: 'forward',
            account: resolvedAccount,
            originalEmail: resolvedOriginalEmail,
            to: normalizedTo,
            content: message,
            isHtml: true,
            actorUserId,
            forwardVersion: normalizedForwardVersion,
        });
    }

    const subject = String(resolvedOriginalEmail.subject || '').startsWith('Fwd:')
        ? resolvedOriginalEmail.subject
        : `Fwd: ${resolvedOriginalEmail.subject}`;
    const requestFingerprint = buildRequestFingerprint({
        operationType: 'forward',
        actorUserId,
        accountId: resolvedAccount.id,
        sourceEmailId: resolvedOriginalEmail.id,
        recipients: { to: normalizedTo },
        subject,
        isHtml: true,
        content: message,
        attachments: [],
        forwardVersion: normalizedForwardVersion,
    });
    const result = await executeOutboundSend({
        idempotencyKey,
        operationType: 'forward',
        actorUserId,
        accountId: resolvedAccount.id,
        sourceEmailId: resolvedOriginalEmail.id,
        requestFingerprint,
        send: ({ wireMessageId }) => emailSender.sendForward({
            account: resolvedAccount,
            originalEmail: resolvedOriginalEmail,
            to: normalizedTo,
            message,
            messageId: wireMessageId,
            actorUserId,
            forwardVersion: normalizedForwardVersion,
        }),
        findExistingOutgoing,
        finalizeSend: options => saveOutgoingEmail({
            ...options,
            operationType: 'forward',
            originalEmail: resolvedOriginalEmail,
            account: resolvedAccount,
            actorUserId,
            subject,
            to: normalizedTo,
            cc: null,
            bcc: null,
            isHtml: true,
            attachments: [],
            source,
        }),
        sendContext: buildSendContext({
            operationType: 'forward',
            subject,
            to: normalizedTo,
            cc: null,
            content: message,
            isHtml: true,
            attachments: [],
            senderEmail: resolvedAccount.email,
        }),
    });
    return { ...result, source };
}

async function sendComposeAndPersist({
    account,
    accountId,
    to,
    cc = [],
    bcc = [],
    subject,
    content,
    isHtml = false,
    attachments = [],
    actorUserId = null,
    source = 'compose_api',
    idempotencyKey = null,
} = {}) {
    const validated = validateComposePayload({ to, cc, bcc, subject, content, isHtml });
    const resolvedAccount = account || await findOperationalAccountByPk(accountId);
    if (!resolvedAccount) {
        throw new ComposeValidationError('发件邮箱不存在', 'MAIL_ACCOUNT_NOT_FOUND', 404);
    }
    if (resolvedAccount.isActive === false) {
        throw new ComposeValidationError('该发件邮箱已停用，无法发送邮件', 'MAIL_ACCOUNT_INACTIVE');
    }
    if (!resolvedAccount.smtpHost) {
        throw new ComposeValidationError('该发件邮箱未配置发信服务器（SMTP）', 'SMTP_NOT_CONFIGURED');
    }

    const canonicalTo = validated.toList.join(', ');
    const canonicalCc = validated.ccList.length > 0 ? validated.ccList.join(', ') : null;
    const canonicalBcc = validated.bccList.length > 0 ? validated.bccList.join(', ') : null;

    let validatedAttachments = [];
    try {
        validatedAttachments = resolveReplyAttachments(attachments);
        emailSender.validateReplyContent({
            content: validated.content,
            isHtml: validated.isHtml,
        });
        if (typeof emailSender.validateOutboundPayload === 'function') {
            await emailSender.validateOutboundPayload({
                operationType: 'compose',
                account: resolvedAccount,
                to: validated.toList,
                content: validated.content,
                isHtml: validated.isHtml,
                attachments: validatedAttachments,
                actorUserId,
            });
        }
    } finally {
        closeTrustedReplyAttachments(validatedAttachments);
    }

    const requestFingerprint = buildRequestFingerprint({
        operationType: 'compose',
        actorUserId,
        accountId: resolvedAccount.id,
        sourceEmailId: null,
        recipients: {
            to: validated.toList,
            cc: validated.ccList,
            bcc: validated.bccList,
        },
        subject: validated.subject,
        isHtml: validated.isHtml,
        content: validated.content,
        attachments: validatedAttachments,
    });

    const result = await executeOutboundSend({
        idempotencyKey,
        operationType: 'compose',
        actorUserId,
        accountId: resolvedAccount.id,
        sourceEmailId: null,
        requestFingerprint,
        send: async ({ wireMessageId }) => {
            const trustedAttachments = resolveReplyAttachments(attachments);
            try {
                return await emailSender.sendCompose({
                    account: resolvedAccount,
                    to: validated.toList,
                    cc: validated.ccList,
                    bcc: validated.bccList,
                    subject: validated.subject,
                    content: validated.content,
                    isHtml: validated.isHtml,
                    attachments: trustedAttachments,
                    messageId: wireMessageId,
                    actorUserId,
                });
            } finally {
                closeTrustedReplyAttachments(trustedAttachments);
            }
        },
        findExistingOutgoing,
        finalizeSend: options => saveOutgoingEmail({
            ...options,
            operationType: 'compose',
            originalEmail: null,
            account: resolvedAccount,
            actorUserId,
            subject: validated.subject,
            to: canonicalTo,
            cc: canonicalCc,
            bcc: canonicalBcc,
            isHtml: validated.isHtml,
            attachments: validatedAttachments,
            source,
        }),
        sendContext: buildSendContext({
            operationType: 'compose',
            subject: validated.subject,
            to: canonicalTo,
            cc: canonicalCc,
            bcc: canonicalBcc,
            content: validated.content,
            isHtml: validated.isHtml,
            attachments: validatedAttachments,
            senderEmail: resolvedAccount.email,
        }),
    });

    if (result?.sentEmail && !result.replay) {
        setImmediate(() => {
            const queue=require('./backgroundCommands');
            (queue.web()?queue.submit('preload',{id:result.sentEmail.id,accountId:result.sentEmail.accountId}):require('./translationPreloader').processSingleEmail(result.sentEmail))
                .catch(err => console.error('[Compose] Background translation preload failed:', err.message));
        });
    }

    return { ...result, source };
}

async function reconcileOutboundAttempt({ attempt, existingEmail, transaction, source = 'wire_message_reconciliation' } = {}) {
    if (!attempt || !existingEmail) throw new Error('Outbound reconciliation requires an attempt and email');
    await lockAuthorizationStateShared(transaction, sequelize);
    const reconciledSentAt = readValue(existingEmail, 'sentAt')
        || readValue(existingEmail, 'receivedAt')
        || readValue(attempt, 'createdAt')
        || new Date();

    if (attempt.operationType === 'compose' || attempt.sourceEmailId === null || attempt.sourceEmailId === undefined) {
        await existingEmail.update({
            status: 'resolved',
            isRead: true,
            direction: 'outgoing',
            replyTo: null,
            sentBy: readValue(attempt, 'actorUserId') ?? null,
            sentAt: reconciledSentAt,
        }, transaction ? { transaction } : undefined);
        return { outgoingEmail: existingEmail, resolutionSource: 'wire_message_reconciliation' };
    }

    const sourceEmail = typeof Email?.findByPk === 'function'
        ? await Email.findByPk(attempt.sourceEmailId, {
            transaction,
            ...(transaction?.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
        })
        : null;
    if (!sourceEmail) throw new Error('Original email not found during outbound reconciliation');

    const outgoingUpdates = {
        status: 'resolved',
        isRead: true,
        direction: 'outgoing',
        replyTo: sourceEmail.id,
        sentBy: readValue(attempt, 'actorUserId') ?? null,
        sentAt: reconciledSentAt,
    };
    if (attempt.operationType === 'reply') {
        outgoingUpdates.rfcInReplyTo = sourceEmail.messageId || null;
        outgoingUpdates.rfcReferences = buildReplyReferences(sourceEmail);
    }
    await existingEmail.update(outgoingUpdates, transaction ? { transaction } : undefined);

    await sourceEmail.update(
        attempt.operationType === 'reply' ? buildOriginalEmailReplyUpdates() : { isForwarded: true },
        transaction ? { transaction } : undefined,
    );
    await recordOutboundProcessingEvents({
        sourceEmail,
        sentEmail: existingEmail,
        actorUserId: attempt.actorUserId,
        operationType: attempt.operationType,
        source,
        transaction,
    });
    return { outgoingEmail: existingEmail, resolutionSource: 'wire_message_reconciliation' };
}

module.exports = {
    OUTBOUND_SENT_COPY_WINDOW_MS,
    MAX_COMPOSE_RECIPIENTS,
    ComposeValidationError,
    validateComposePayload,
    buildReplyReferences,
    buildOriginalEmailReplyUpdates,
    findExistingOutgoing,
    hasSameRecipients,
    isSafeExistingOutgoingEmail,
    reconcileOutboundAttempt,
    sendReplyAndPersist,
    sendForwardAndPersist,
    sendComposeAndPersist,
};
