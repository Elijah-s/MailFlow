'use strict';
const { EmailInlineImageRef } = require('../../models');
const { extractReferencedMailInlineRefIds,tokenizeHtmlForDedup,areDedupHtmlTokenListsEqual } = require('../mailInlineImageHtml');
const { isSentFolder } = require('../../utils/sentFolders');
const { UPLOADS_DIR,LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS,OUTGOING_SENT_COPY_WINDOW_MS,UID_CLAIM_MATCH_MODES } = require('./shared.js');
const { digest, fileDigest } = require('./attachmentIO');
function normalizeRecipientAddresses(value) {
        return [...new Set(String(value || '')
            .split(',')
            .map(address => address.trim().toLowerCase())
            .filter(Boolean))]
            .sort();
    }

function hasCompatibleRecipients(collision, payload) {
        const fields = ['to', 'cc', 'bcc'];
        const existingByField = fields.map(field => this.normalizeRecipientAddresses(collision?.[field]));
        const incomingByField = fields.map(field => this.normalizeRecipientAddresses(payload?.[field]));
        const exact = existingByField.every((addresses, index) => (
            JSON.stringify(addresses) === JSON.stringify(incomingByField[index])
        ));
        if (exact) return true;

        const explicitlyIncomplete = collision?.recipientInfoIncomplete === true
            && collision?.recipientInfoReason === 'sent_copy_missing_recipients'
            && collision?.direction === 'outgoing';
        const createdAt = new Date(collision?.createdAt).getTime();
        const legacyCapture = Number.isFinite(createdAt) && createdAt < LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS;
        if (!explicitlyIncomplete && !legacyCapture) return false;

        if (
            JSON.stringify(existingByField[1]) !== JSON.stringify(incomingByField[1])
            || JSON.stringify(existingByField[2]) !== JSON.stringify(incomingByField[2])
        ) {
            return false;
        }

        const existingTo = new Set(existingByField[0]);
        const incomingTo = new Set(incomingByField[0]);
        return existingTo.size > 0 && [...existingTo].every(address => incomingTo.has(address));
    }

async function loadInlineImageRefShaMap(emailId, options = {}) {
        const refMap = new Map();
        const normalizedId = Number.parseInt(String(emailId ?? ''), 10);
        if (!Number.isFinite(normalizedId) || normalizedId <= 0) return refMap;
        if (!EmailInlineImageRef || typeof EmailInlineImageRef.findAll !== 'function') return refMap;

        const query = {
            where: { emailId: normalizedId },
            attributes: ['refId', 'sha256'],
        };
        if (options.transaction) {
            query.transaction = options.transaction;
        }
        const rows = await EmailInlineImageRef.findAll(query);
        for (const row of rows || []) {
            if (row?.refId && row?.sha256) {
                refMap.set(String(row.refId).trim().toLowerCase(), String(row.sha256).trim().toLowerCase());
            }
        }
        return refMap;
    }

async function isSameParsedMessage(collision, payload, options = {}) {
        const sameAccount = collision.accountId === payload.accountId;
        const sameFolder = sameAccount && collision.folder === payload.folder;
        const sameDirection = (collision.direction || 'incoming') === payload.direction;
        const sameFrom = (collision.from || '') === payload.from;
        const sameSubject = (collision.subject || '') === payload.subject;
        const sameTo = (collision.to || '') === payload.to;
        const sameRecipients = this.hasCompatibleRecipients(collision, payload);
        const sameReceivedAt = collision.receivedAt
            ? Math.abs(new Date(collision.receivedAt).getTime() - new Date(payload.receivedAt).getTime()) < 5 * 60 * 1000
            : false;
        const sameContent = await this.hasSameMessageContent(collision, payload, options);
        const sameAttachments = await this.hasSameAttachmentContent(collision, payload);
        const sameRfcIdentity = this.hasSameRfcIdentity(collision, payload);
        return {
            sameAccount,
            sameFolder,
            sameDirection,
            sameFrom,
            sameSubject,
            sameTo,
            sameRecipients,
            sameReceivedAt,
            sameContent,
            sameAttachments,
            sameRfcIdentity,
        };
    }

async function hasSameMessageContent(collision, payload, options = {}) {
        let comparableFields = 0;

        // 1. Plain text body: exact match
        const existingBody = typeof collision?.body === 'string' ? collision.body : '';
        const incomingBody = typeof payload?.body === 'string' ? payload.body : '';
        const existingHasBody = existingBody.trim().length > 0;
        const incomingHasBody = incomingBody.trim().length > 0;
        if (existingHasBody || incomingHasBody) {
            if (!existingHasBody || !incomingHasBody || existingBody !== incomingBody) {
                return false;
            }
            comparableFields += 1;
        }

        // 2. HTML body: exact match fast path, falling back to structured htmlparser2
        // image-digest token comparison when either side references externalized inline images.
        const existingHtml = typeof collision?.htmlBody === 'string' ? collision.htmlBody : '';
        const incomingHtml = typeof (payload?.rawHtmlBody ?? payload?.htmlBody) === 'string'
            ? (payload?.rawHtmlBody ?? payload?.htmlBody)
            : '';
        const existingHasHtml = existingHtml.trim().length > 0;
        const incomingHasHtml = incomingHtml.trim().length > 0;
        if (existingHasHtml || incomingHasHtml) {
            if (!existingHasHtml || !incomingHasHtml) {
                return false;
            }
            if (existingHtml !== incomingHtml) {
                const existingRefIds = extractReferencedMailInlineRefIds(existingHtml);
                const incomingRefIds = extractReferencedMailInlineRefIds(incomingHtml);
                if (existingRefIds.size === 0 && incomingRefIds.size === 0) {
                    return false;
                }

                const existingRefMap = existingRefIds.size > 0
                    ? await loadInlineImageRefShaMap(collision?.id, options)
                    : new Map();
                const incomingRefMap = new Map();
                if (Array.isArray(payload?.inlineImageRefs)) {
                    for (const ref of payload.inlineImageRefs) {
                        if (ref?.refId && ref?.sha256) {
                            incomingRefMap.set(String(ref.refId).trim().toLowerCase(), String(ref.sha256).trim().toLowerCase());
                        }
                    }
                }
                const existingTokens = tokenizeHtmlForDedup(existingHtml, existingRefMap);
                const incomingTokens = tokenizeHtmlForDedup(incomingHtml, incomingRefMap);
                if (!areDedupHtmlTokenListsEqual(existingTokens, incomingTokens)) {
                    return false;
                }
            }
            comparableFields += 1;
        }

        return comparableFields > 0;
    }

function extractRfcMessageIdBase(messageId) {
        const match = String(messageId || '').match(/^(<[^>\r\n]+>)(?:#.*)?$/);
        return match ? match[1] : null;
    }

function hasSameRfcIdentity(collision, payload) {
        const existingRfcMessageId = this.extractRfcMessageIdBase(collision?.messageId);
        const incomingRfcMessageId = this.extractRfcMessageIdBase(payload?.rfcMessageId);
        return existingRfcMessageId === incomingRfcMessageId;
    }

async function getAttachmentContentHash(attachment) {
    if (Buffer.isBuffer(attachment?._content)) return digest(attachment._content);
    const filePath = this.attachmentStaging.resolveStoredPath(attachment?.path, UPLOADS_DIR);
    if (!filePath) return null;
    try { return (await fileDigest(filePath)).sha256; } catch { return null; }
}

async function getComparableAttachmentDescriptors(attachments) {
        if (!Array.isArray(attachments)) return null;

        const descriptors = [];
        for (const attachment of attachments) {
            const sha256 = await this.getAttachmentContentHash(attachment);
            if (!sha256) return null;
            descriptors.push({
                filename: String(attachment?.filename || ''),
                size: Number(attachment?.size || 0),
                contentType: String(attachment?.contentType || attachment?.type || ''),
                sha256,
            });
        }

        return descriptors.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    }

async function hasSameOutgoingAttachmentContent(collision, payload) {
        const existingAttachments = collision?.attachments == null
            ? []
            : (Array.isArray(collision.attachments) ? collision.attachments : null);
        const rawIncomingAttachments = payload?.attachments == null
            ? []
            : (Array.isArray(payload.attachments) ? payload.attachments : null);
        if (!existingAttachments || !rawIncomingAttachments) return false;

        // Locally persisted outgoing emails store regular file attachments only;
        // IMAP Sent copies also include inline cid: image parts from simpleParser.
        const incomingAttachments = rawIncomingAttachments.filter(att => !att?.isInline);
        const existingHasAttachments = Boolean(collision?.hasAttachment) && existingAttachments.length > 0;
        const incomingHasAttachments = incomingAttachments.length > 0;
        if (existingHasAttachments !== incomingHasAttachments) return false;
        if (!existingHasAttachments) {
            return existingAttachments.length === 0 && incomingAttachments.length === 0;
        }
        if (existingAttachments.length !== incomingAttachments.length) {
            return false;
        }

        const existing = await this.getComparableAttachmentDescriptors(existingAttachments);
        const incoming = await this.getComparableAttachmentDescriptors(incomingAttachments);
        if (!existing || !incoming) return false;
        const existingHashes = existing.map(item => item.sha256).sort();
        const incomingHashes = incoming.map(item => item.sha256).sort();
        return JSON.stringify(existingHashes) === JSON.stringify(incomingHashes);
    }

async function hasSameAttachmentContent(collision, payload) {
        const existingHasAttachments = Boolean(collision?.hasAttachment);
        const incomingHasAttachments = Boolean(payload?.hasAttachment);
        if (existingHasAttachments !== incomingHasAttachments) return false;

        const existingAttachments = collision?.attachments == null
            ? []
            : (Array.isArray(collision.attachments) ? collision.attachments : null);
        const incomingAttachments = payload?.attachments == null
            ? []
            : (Array.isArray(payload.attachments) ? payload.attachments : null);
        if (!existingAttachments || !incomingAttachments) return false;
        if (!existingHasAttachments) {
            return existingAttachments.length === 0 && incomingAttachments.length === 0;
        }

        if (existingAttachments.length === 0 || incomingAttachments.length === 0) return false;
        if (existingAttachments.length !== incomingAttachments.length) return false;

        const existing = await this.getComparableAttachmentDescriptors(existingAttachments);
        const incoming = await this.getComparableAttachmentDescriptors(incomingAttachments);
        return existing !== null && incoming !== null && JSON.stringify(existing) === JSON.stringify(incoming);
    }

async function isStrictParsedMessageMatch(collision, payload, options = {}) {
        const same = await this.isSameParsedMessage(collision, payload, options);
        return same.sameAccount
            && same.sameDirection
            && same.sameFrom
            && same.sameSubject
            && same.sameRecipients
            && same.sameReceivedAt
            && same.sameContent
            && same.sameAttachments
            && same.sameRfcIdentity;
    }

function normalizeComparableHeaderValue(value) {
        return String(value ?? '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

function hasExactNormalizedRecipients(collision, payload, { allowStrippedSentBcc = false } = {}) {
        return ['to', 'cc', 'bcc'].every(field => {
            const left = this.normalizeRecipientAddresses(collision?.[field]);
            const right = this.normalizeRecipientAddresses(payload?.[field]);
            if (allowStrippedSentBcc && field === 'bcc' && left.length > 0 && right.length === 0) {
                return true;
            }
            return JSON.stringify(left) === JSON.stringify(right);
        });
    }

async function isOutgoingSentCopyMatch(collision, payload) {
        if (!collision || !payload) return false;
        if (payload.direction !== 'outgoing' || !isSentFolder(payload.folder)) return false;
        if (collision.direction !== 'outgoing') return false;
        if (collision.sentBy === null || collision.sentBy === undefined) return false;
        if (collision.sentAt === null || collision.sentAt === undefined) return false;
        if (collision.recipientInfoIncomplete === true || payload.recipientInfoIncomplete === true) return false;

        const canonicalMessageId = String(collision.messageId || '');
        const payloadMessageId = String(payload.rfcMessageId || '');
        const payloadStoredMessageId = String(payload.messageId || payloadMessageId);
        const canonicalRfcMessageId = this.extractRfcMessageIdBase(canonicalMessageId);
        const payloadRfcMessageId = this.extractRfcMessageIdBase(payloadMessageId);
        const hasExactNonDerivedRfcMessageId = Boolean(canonicalRfcMessageId)
            && canonicalMessageId === canonicalRfcMessageId
            && payloadMessageId === payloadRfcMessageId
            && payloadStoredMessageId === payloadMessageId
            && canonicalMessageId === payloadMessageId;
        if (!hasExactNonDerivedRfcMessageId) return false;

        const sameAccount = collision.accountId !== null
            && collision.accountId !== undefined
            && payload.accountId !== null
            && payload.accountId !== undefined
            && String(collision.accountId) === String(payload.accountId);
        const sameFrom = this.normalizeComparableHeaderValue(collision.from)
            === this.normalizeComparableHeaderValue(payload.from);
        const sameSubject = this.normalizeComparableHeaderValue(collision.subject)
            === this.normalizeComparableHeaderValue(payload.subject);
        if (!sameAccount || !sameFrom || !sameSubject || !this.hasExactNormalizedRecipients(collision, payload, { allowStrippedSentBcc: true })) {
            return false;
        }
        if (!await this.hasSameOutgoingAttachmentContent(collision, payload)) return false;

        const sentAt = new Date(collision.sentAt).getTime();
        const receivedAt = new Date(payload.receivedAt).getTime();
        return Number.isFinite(sentAt)
            && Number.isFinite(receivedAt)
            && Math.abs(sentAt - receivedAt) < OUTGOING_SENT_COPY_WINDOW_MS;
    }

async function matchesUidClaimCandidate(candidate, payload, matchMode = UID_CLAIM_MATCH_MODES.STRICT, options = {}) {
        if (matchMode === UID_CLAIM_MATCH_MODES.STRICT) {
            return this.isStrictParsedMessageMatch(candidate, payload, options);
        }
        if (matchMode === UID_CLAIM_MATCH_MODES.OUTGOING_SENT_COPY) {
            return await this.isOutgoingSentCopyMatch(candidate, payload);
        }
        throw new Error(`Unsupported UID claim match mode: ${matchMode}`);
    }

module.exports = {
    normalizeRecipientAddresses,
    hasCompatibleRecipients,
    loadInlineImageRefShaMap,
    isSameParsedMessage,
    hasSameMessageContent,
    extractRfcMessageIdBase,
    hasSameRfcIdentity,
    getAttachmentContentHash,
    getComparableAttachmentDescriptors,
    hasSameOutgoingAttachmentContent,
    hasSameAttachmentContent,
    isStrictParsedMessageMatch,
    normalizeComparableHeaderValue,
    hasExactNormalizedRecipients,
    isOutgoingSentCopyMatch,
    matchesUidClaimCandidate,
};
