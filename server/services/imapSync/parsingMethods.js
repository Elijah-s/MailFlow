'use strict';

const path = require('path');
const fs = require('fs');
const { digest, limited, writeNew } = require('./attachmentIO');
const {isSentFolder} = require('../../utils/sentFolders');
const {
    UPLOADS_DIR,
    parsePositiveInteger,
    requireOperationalSourceAccount,
    ALLOW_SELF_SIGNED_CERTS,
    IMAP_OPERATION_TIMEOUT_MS,
    stripHtmlTags,
    normalizePlainPreview,
    UID_CLAIM_MATCH_MODES,
    OUTGOING_SENT_COPY_CLAIM_EXISTS,
    BODY_FETCH_PERMANENT_ERROR_CODES,
    BODY_FETCH_NON_SKIPPABLE_ERROR_CODES,
    createBodyFetchError,
    isEffectivelyEmptyBody,
} = require('./shared.js');
const {
    EmailImapUidClaim,
    EmailInlineImageRef,
    Email,
    sequelize,
} = require('../../models');
const {
    isInlineImageWriteEnabled,
} = require('../mailInlineImageStore');
const {
    externalizeInlineImagesInHtml,
} = require('../mailInlineImageHtml');
const {
    getMailAccountSourceMutationLockName,
} = require('../mailAccountLifecycleService');
const {
    createSafeImapConnection,
    closeSafeImapConnection,
    withTimeout,
} = require('./connection.js');
const {
    simpleParser,
} = require('mailparser');
const {
    extractRecipientFields,
} = require('../../utils/recipientFields');
const crypto = require('crypto');
const {
    Op,
} = require('sequelize');
const {
    buildClaimWhere,
    toEmailImapUid,
    isInboxFolder,
    createIngestContext,
    buildUidIdentity,
    normalizeFolderUidMetadata,
} = require('./folderState.js');

function normalizeHeaderReferences(value) {
    if (!value) return null;
    const raw = Array.isArray(value) ? value.join(' ') : String(value);
    const normalized = raw.replace(/\s+/g, ' ').trim();
    return normalized || null;
}

function getUploadsFilenameFromPath(value) {
        const input = String(value || '');
        const match = input.match(/\/(?:api\/)?uploads\/([^?#]+)/);
        return match?.[1] ? path.basename(decodeURIComponent(match[1])) : null;
    }

async function areAllAttachmentFilesPresent(attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return false;
    for (const att of attachments) {
        const filename = this.getUploadsFilenameFromPath(att?.path);
        if (!filename) return false;
        const stat = await limited(()=>fs.promises.lstat(path.join(UPLOADS_DIR,filename))).catch(()=>null);
        if (!stat?.isFile()) return false;
    }
    return true;
}

async function getEmailSourceUid(email, context = {}) {
        const emailId = Number.parseInt(String(email?.id || ''), 10);
        if (!Number.isFinite(emailId) || emailId <= 0) return null;

        const accountId = Number.parseInt(String(context.account?.id ?? email?.accountId ?? ''), 10);
        const folder = String(context.folder || email?.folder || '').trim();
        const uidMetadata = context.uidMetadata;
        const uidValidity = parsePositiveInteger(uidMetadata?.uidValidity);
        if (!Number.isFinite(accountId) || accountId <= 0 || !folder) return null;
        if (!uidMetadata?.uidValidityKnown || !uidMetadata.mailboxFingerprint || !uidValidity) return null;

        // A stored UID is usable only for the UIDVALIDITY/mailbox generation it was claimed under.
        const claim = await EmailImapUidClaim.findOne({
            where: {
                emailId,
                accountId,
                folder,
                mailboxFingerprint: uidMetadata.mailboxFingerprint,
                uidValidity,
                uidValidityKnown: true,
            },
            order: [
                ['updatedAt', 'DESC'],
                ['id', 'DESC'],
            ],
        });
        return parsePositiveInteger(claim?.imapUid);
    }

async function findEmailUidByMessageIdDetailed(connection, email) {
        const rfcMessageId = this.extractRfcMessageIdBase(email?.messageId);
        if (!rfcMessageId) {
            return { uid: null, reason: 'missing_local_message_id' };
        }

        const messages = await connection.search(
            [['HEADER', 'MESSAGE-ID', rfcMessageId]],
            { bodies: ['HEADER'], markSeen: false },
        );
        if (!Array.isArray(messages) || messages.length === 0) {
            return { uid: null, reason: 'not_found' };
        }
        // HEADER search is a substring match; never move an arbitrary candidate.
        const matches = messages.filter(message => {
            const ids = message.parts?.find(part => part.which === 'HEADER')?.body?.['message-id'];
            return Array.isArray(ids) && ids.length === 1 && ids[0].trim() === rfcMessageId;
        });
        if (matches.length === 0) {
            return { uid: null, reason: 'not_found' };
        }
        if (matches.length > 1) {
            return { uid: null, reason: 'ambiguous' };
        }
        const uid = parsePositiveInteger(matches[0].attributes?.uid);
        if (!uid) {
            return { uid: null, reason: 'invalid_uid' };
        }
        return { uid, reason: 'matched' };
    }

async function findEmailUidByMessageId(connection, email) {
        const resolved = await this.findEmailUidByMessageIdDetailed(connection, email);
        return resolved?.uid || null;
    }

async function resolveSourceUidForEmailDetailed(email, { account, folder, uidMetadata, connection } = {}) {
        const storedUid = await this.getEmailSourceUid(email, { account, folder, uidMetadata });
        if (storedUid) {
            return { uid: storedUid, source: 'claim', reason: 'matched' };
        }
        const byMessageId = await this.findEmailUidByMessageIdDetailed(connection, email);
        return {
            uid: byMessageId?.uid || null,
            source: 'message_id',
            reason: byMessageId?.reason || 'not_found',
        };
    }

async function resolveSourceUidForEmail(email, { account, folder, uidMetadata, connection } = {}) {
        const resolved = await this.resolveSourceUidForEmailDetailed(email, {
            account,
            folder,
            uidMetadata,
            connection,
        });
        return resolved?.uid || null;
    }

async function getLatestEmailUidClaimSnapshot(email, context = {}) {
        const emailId = parsePositiveInteger(email?.id);
        const accountId = parsePositiveInteger(context.account?.id ?? email?.accountId);
        const folder = String(context.folder || email?.folder || '').trim();
        if (!emailId || !accountId || !folder || typeof EmailImapUidClaim?.findAll !== 'function') {
            return undefined;
        }

        const rows = await EmailImapUidClaim.findAll({
            where: {
                emailId,
                accountId,
                folder,
            },
            order: [
                ['updatedAt', 'DESC'],
                ['id', 'DESC'],
            ],
            limit: 1,
        });
        const claim = rows?.[0] || null;
        if (!claim) {
            return {
                claimPresent: false,
                claimMailboxFingerprint: null,
                claimUidValidity: null,
            };
        }
        return {
            claimPresent: true,
            claimMailboxFingerprint: claim.mailboxFingerprint ? String(claim.mailboxFingerprint) : null,
            claimUidValidity: parsePositiveInteger(claim.uidValidity),
        };
    }

function assertFetchedMessageMatches(email, parsed, errorContext = null) {
        const localRfcMessageId = this.extractRfcMessageIdBase(email?.messageId);
        if (!localRfcMessageId) {
            throw createBodyFetchError(
                BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
                '本地邮件缺少有效的 Message-ID，无法核验补抓内容的身份',
                errorContext,
            );
        }
        const fetchedMessageId = String(parsed?.messageId || '').trim();
        if (fetchedMessageId !== localRfcMessageId) {
            throw createBodyFetchError(
                BODY_FETCH_PERMANENT_ERROR_CODES.MESSAGE_ID_MISMATCH,
                `获取的邮件 Message-ID 与本地记录不一致（期望 ${localRfcMessageId}，实际 ${fetchedMessageId || '无'}）`,
                errorContext,
            );
        }
    }

async function fetchAttachmentsForEmail(email, options = {}) {
        const force = Boolean(options.force);

        if (!email) throw new Error('Email is required');
        if (!Number.isFinite(email.accountId)) throw new Error('邮件缺少 accountId');

        const existingAttachments = email.attachments || [];
        const sourceMutationLock = await this.acquireSourceAdvisoryLock(
            this.sourceMutationSequelize,
            getMailAccountSourceMutationLockName(email.accountId),
        );
        try {
            const account = await requireOperationalSourceAccount(email.accountId);
            if (!force && await this.areAllAttachmentFilesPresent(existingAttachments)) {
                return { skipped: true, reason: 'already_present', attachments: existingAttachments };
            }
            return await this._fetchAttachmentsWithSourceLock(email, account, {
                existingAttachments,
            });
        } finally {
            await sourceMutationLock.release();
        }
    }

async function _fetchAttachmentsWithSourceLock(email, account, { existingAttachments }) {
        const config = {
            imap: {
                user: account.username,
                password: account.password,
                host: account.imapHost,
                port: account.imapPort,
                tls: true,
                tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                authTimeout: 30000,
            },
        };

        let connection = null;
        try {
            connection = await createSafeImapConnection(config, account.email);

            let boxInfo;
            try {
                boxInfo = await connection.openBox(email.folder);
            } catch {
                throw new Error(`打开文件夹失败: ${email.folder}`);
            }

            const uidMetadata = normalizeFolderUidMetadata(boxInfo, account);
            const emailUid = await this.resolveSourceUidForEmail(email, {
                account,
                folder: email.folder,
                uidMetadata,
                connection,
            });
            if (!emailUid) {
                throw new Error(`未在文件夹 ${email.folder} 根据 Message-ID 找到该邮件，无法获取附件`);
            }

            const searchCriteria = [['UID', String(emailUid)]];
            const fetchOptions = { bodies: [''], markSeen: false };
            const messages = await connection.search(searchCriteria, fetchOptions);
            if (!messages || messages.length === 0) {
                throw new Error(`未在文件夹 ${email.folder} 找到该邮件（UID=${emailUid}）`);
            }

            const item = messages[0];
            const allPart = item.parts?.find(part => part.which === '');
            if (!allPart || !allPart.body) {
                throw new Error('无法读取邮件原始内容');
            }

            const parsed = await simpleParser(allPart.body);
            this.assertFetchedMessageMatches(email, parsed);
            const attachmentData = [];

            if (Array.isArray(parsed.attachments) && parsed.attachments.length > 0) {
                for (const att of parsed.attachments) {
                    const safeFilename = `${Date.now()}-${crypto.randomUUID()}-${(att.filename || 'unnamed').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
                    const filePath = path.join(UPLOADS_DIR, safeFilename);
                    try {
                        await writeNew(filePath, att.content);
                        attachmentData.push({
                            filename: att.filename || 'unnamed',
                            path: `/api/uploads/${safeFilename}`,
                            size: att.size,
                            contentType: att.contentType,
                        });
                    } catch (err) {
                        console.error('[IMAP Sync] Save attachment error:', err);
                    }
                }
            }

            // Never wipe existing attachment metadata when IMAP returns no attachments or saving fails.
            // This keeps the UI consistent and allows retries without losing historical records.
            const nextAttachments = attachmentData.length > 0 && attachmentData.length === parsed.attachments.length ? attachmentData : existingAttachments;
            const nextHasAttachment = Boolean(email.hasAttachment) || nextAttachments.length > 0;

            await email.update({
                hasAttachment: nextHasAttachment,
                attachments: nextAttachments,
            });

            return {
                skipped: false,
                attachments: nextAttachments,
                updated: attachmentData.length > 0,
                reason: attachmentData.length > 0 ? undefined : 'no_new_attachments',
            };
        } finally {
            closeSafeImapConnection(connection);
        }
    }

async function fetchBodyForEmail(email, options = {}) {
        const force = Boolean(options.force);
        const timeoutMs = Number.isFinite(IMAP_OPERATION_TIMEOUT_MS) && IMAP_OPERATION_TIMEOUT_MS > 0
            ? IMAP_OPERATION_TIMEOUT_MS
            : 120000;

        if (!email) throw new Error('Email is required');
        if (!Number.isFinite(email.accountId)) throw new Error('邮件缺少 accountId');

        const hasBody = Boolean(String(email.body || '').trim());
        const hasHtmlBody = Boolean(String(email.htmlBody || '').trim());
        let result;
        let persistedEffectiveBody = null;
        const sourceMutationLock = await this.acquireSourceAdvisoryLock(
            this.sourceMutationSequelize,
            getMailAccountSourceMutationLockName(email.accountId),
        );
        try {
            const account = await requireOperationalSourceAccount(email.accountId);
            if (!force && (hasBody || hasHtmlBody)) {
                result = { skipped: true, reason: 'already_present' };
            } else {
                result = await this._fetchBodyWithSourceLock(email, account, {
                    timeoutMs,
                    onBodyPersisted: (hasEffective) => {
                        persistedEffectiveBody = Boolean(hasEffective);
                    },
                });
            }
        } finally {
            await sourceMutationLock.release();
        }

        const shouldClearSkip = result?.skipped
            ? !isEffectivelyEmptyBody(email.body, email.htmlBody)
            : (persistedEffectiveBody !== false && (persistedEffectiveBody === true || !isEffectivelyEmptyBody(email.body, email.htmlBody)));
        if (shouldClearSkip) {
            await this._clearBodyBackfillSkip?.(email.id);
        }
        return result;
    }

async function _fetchBodyWithSourceLock(email, account, { timeoutMs, onBodyPersisted } = {}) {
        const config = {
            imap: {
                user: account.username,
                password: account.password,
                host: account.imapHost,
                port: account.imapPort,
                tls: true,
                tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                authTimeout: 30000,
            },
        };

        let connection = null;
        try {
            connection = await withTimeout(
                createSafeImapConnection(config, account.email),
                timeoutMs,
                `${account.email} connect ${account.imapHost}:${account.imapPort} (fetchBodyForEmail)`
            );

            const boxInfo = await withTimeout(
                connection.openBox(email.folder),
                timeoutMs,
                `${account.email} openBox ${email.folder} (fetchBodyForEmail)`,
                () => closeSafeImapConnection(connection)
            );

            const uidMetadata = normalizeFolderUidMetadata(boxInfo, account);
            const sourceGeneration = {
                mailboxFingerprint: uidMetadata?.mailboxFingerprint || null,
                uidValidity: uidMetadata?.uidValidityKnown ? parsePositiveInteger(uidMetadata?.uidValidity) : null,
            };
            const capturedClaimSnapshot = await this.getLatestEmailUidClaimSnapshot(email, {
                account,
                folder: email.folder,
            });
            const buildErrorContext = (resolved = null) => {
                const claimSnapshot = capturedClaimSnapshot !== undefined
                    ? capturedClaimSnapshot
                    : (resolved?.source === 'claim'
                        ? {
                            claimPresent: true,
                            claimMailboxFingerprint: sourceGeneration.mailboxFingerprint,
                            claimUidValidity: sourceGeneration.uidValidity,
                        }
                        : undefined);
                return claimSnapshot !== undefined
                    ? { sourceGeneration, claimSnapshot }
                    : { sourceGeneration };
            };

            const localRfcMessageId = this.extractRfcMessageIdBase(email?.messageId);
            if (!localRfcMessageId) {
                throw createBodyFetchError(
                    BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
                    '本地邮件缺少有效的 Message-ID，无法核验补抓内容的身份',
                    buildErrorContext(),
                );
            }

            const resolved = await withTimeout(
                this.resolveSourceUidForEmailDetailed(email, {
                    account,
                    folder: email.folder,
                    uidMetadata,
                    connection,
                }),
                timeoutMs,
                `${account.email} locate Message-ID (fetchBodyForEmail)`,
                () => closeSafeImapConnection(connection)
            );
            const emailUid = resolved?.uid || null;
            if (!emailUid) {
                if (resolved?.reason === 'missing_local_message_id') {
                    throw createBodyFetchError(
                        BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
                        '本地邮件缺少有效的 Message-ID，无法核验补抓内容的身份',
                        buildErrorContext(resolved),
                    );
                }
                if (resolved?.reason === 'ambiguous') {
                    throw createBodyFetchError(
                        BODY_FETCH_NON_SKIPPABLE_ERROR_CODES.SOURCE_AMBIGUOUS_BY_MESSAGE_ID,
                        `在文件夹 ${email.folder} 根据 Message-ID 匹配到多封邮件，无法唯一确定正文来源`,
                        buildErrorContext(resolved),
                    );
                }
                if (resolved?.reason === 'invalid_uid') {
                    throw createBodyFetchError(
                        BODY_FETCH_NON_SKIPPABLE_ERROR_CODES.SOURCE_INVALID_UID,
                        `在文件夹 ${email.folder} 根据 Message-ID 匹配到无效 UID，无法获取正文`,
                        buildErrorContext(resolved),
                    );
                }
                if (resolved?.reason === 'not_found') {
                    throw createBodyFetchError(
                        BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_MESSAGE_ID,
                        `未在文件夹 ${email.folder} 根据 Message-ID 找到该邮件，无法获取正文`,
                        buildErrorContext(resolved),
                    );
                }
                throw new Error(`未在文件夹 ${email.folder} 根据 Message-ID 找到该邮件，无法获取正文`);
            }

            const searchCriteria = [['UID', String(emailUid)]];
            const fetchOptions = { bodies: [''], markSeen: false };
            const messages = await withTimeout(
                connection.search(searchCriteria, fetchOptions),
                timeoutMs,
                `${account.email} search UID=${emailUid} (fetchBodyForEmail)`,
                () => closeSafeImapConnection(connection)
            );
            if (!messages || messages.length === 0) {
                throw createBodyFetchError(
                    BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
                    `未在文件夹 ${email.folder} 找到该邮件（UID=${emailUid}）`,
                    buildErrorContext(resolved),
                );
            }

            const item = messages[0];
            const allPart = item.parts?.find(part => part.which === '');
            if (!allPart || !allPart.body) {
                throw new Error('无法读取邮件原始内容');
            }

            const parsed = await simpleParser(allPart.body);
            this.assertFetchedMessageMatches(email, parsed, buildErrorContext(resolved));
            const body = parsed.text || '';
            const rawHtmlBody = parsed.html || parsed.textAsHtml || null;
            let htmlBody = rawHtmlBody;
            let externalizedRefs = [];
            if (htmlBody && isInlineImageWriteEnabled()) {
                try {
                    const extResult = await externalizeInlineImagesInHtml(htmlBody);
                    if (extResult.status === 'rewritten') {
                        htmlBody = extResult.htmlBody;
                        externalizedRefs = extResult.refs;
                    } else if (extResult.status === 'aborted') {
                        console.warn(`[IMAP Sync] Inline image externalization aborted on backfill emailId=${email.id}: ${extResult.reason}`);
                    }
                } catch (extErr) {
                    console.warn(`[IMAP Sync] Inline image externalization failed open on backfill emailId=${email.id}: ${extErr.message}`);
                }
            }
            const recipientFields = extractRecipientFields({
                parsed,
                accountEmail: account.email,
                direction: email.direction,
            });
            const preview = (parsed.html
                ? stripHtmlTags(parsed.html)
                : normalizePlainPreview(body)).substring(0, 200).trim();

            // Backfill attachments together with body/htmlBody.
            // Reason: some IMAP timeouts may insert header-only emails (no body, no attachments),
            // and the body backfill is the natural place to restore attachments from the raw source.
            let nextHasAttachment = Boolean(email.hasAttachment);
            let nextAttachments = Array.isArray(email.attachments) ? email.attachments : [];

            const parsedHasAttachments = Array.isArray(parsed.attachments) && parsed.attachments.length > 0;
            const shouldBackfillAttachments = parsedHasAttachments && !await this.areAllAttachmentFilesPresent(nextAttachments);

            if (shouldBackfillAttachments) {
                const attachmentData = [];
                for (const att of parsed.attachments) {
                    const safeFilename = `${Date.now()}-${crypto.randomUUID()}-${(att.filename || 'unnamed').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
                    const filePath = path.join(UPLOADS_DIR, safeFilename);
                    try {
                        await writeNew(filePath, att.content);
                        attachmentData.push({
                            filename: att.filename || 'unnamed',
                            path: `/api/uploads/${safeFilename}`,
                            size: att.size,
                            contentType: att.contentType,
                        });
                    } catch (err) {
                        console.error('[IMAP Sync] Save attachment error (backfill):', err);
                    }
                }
                if (attachmentData.length !== parsed.attachments.length) {
                    throw new Error(`附件保存失败，无法在文件夹 ${email.folder} 恢复附件（UID=${emailUid}）`);
                }
                nextHasAttachment = attachmentData.length > 0;
                nextAttachments = attachmentData;
            } else if (parsedHasAttachments) {
                // Ensure the flag is correct even if we decide not to rewrite files.
                nextHasAttachment = true;
            }

            const persistBackfill = async (transaction) => {
                await email.update({
                    to: recipientFields.to,
                    cc: recipientFields.cc,
                    bcc: recipientFields.bcc,
                    recipientInfoIncomplete: recipientFields.recipientInfoIncomplete,
                    recipientInfoReason: recipientFields.recipientInfoReason,
                    body,
                    htmlBody,
                    preview,
                    hasAttachment: nextHasAttachment,
                    attachments: nextAttachments,
                }, transaction ? { transaction } : undefined);

                if (externalizedRefs.length > 0 && EmailInlineImageRef?.bulkCreate) {
                    await EmailInlineImageRef.bulkCreate(
                        externalizedRefs.map((ref) => ({
                            refId: ref.refId,
                            emailId: email.id,
                            storageVersion: ref.storageVersion || 1,
                            sha256: ref.sha256,
                            mimeType: ref.mimeType,
                            ext: ref.ext,
                            sizeBytes: ref.sizeBytes,
                            width: ref.width ?? null,
                            height: ref.height ?? null,
                        })),
                        {
                            ignoreDuplicates: true,
                            ...(transaction ? { transaction } : {}),
                        }
                    );
                }
            };

            if (externalizedRefs.length > 0 && typeof sequelize?.transaction === 'function') {
                await sequelize.transaction(async (transaction) => {
                    await persistBackfill(transaction);
                });
            } else {
                await persistBackfill(null);
            }

            if (typeof onBodyPersisted === 'function') {
                onBodyPersisted(!isEffectivelyEmptyBody(body, htmlBody));
            }

            return { skipped: false };
        } finally {
            closeSafeImapConnection(connection);
        }
    }

function extractRawMessage(item) {
        const allPart = item.parts?.find(part => part.which === '');
        const imapUid = parsePositiveInteger(item.attributes?.uid);
        if (!allPart || !allPart.body) return { raw: null, imapUid };
        return { raw: allPart.body, imapUid };
    }

function buildGeneratedMessageId({ accountId, folder, imapUid, identity, sourceContentHash = null }) {
        if (identity?.uidValidityKnown) {
            return `gen-${accountId}-${folder}-${identity.mailboxFingerprint}-${identity.uidValidity}-${imapUid}`;
        }
        const contentSuffix = sourceContentHash ? `-${sourceContentHash.slice(0, 32)}` : '';
        return `gen-${accountId}-${folder}-${imapUid || Date.now()}${contentSuffix}`;
    }

function buildDerivedMessageId({ rfcMessageId, accountId, folder, imapUid, identity, sourceContentHash = null }) {
        if (identity?.uidValidityKnown) {
            return `${rfcMessageId}#${accountId}:${folder}:${identity.mailboxFingerprint}:${identity.uidValidity}:${imapUid}`;
        }
        const contentSuffix = sourceContentHash ? `:${sourceContentHash.slice(0, 32)}` : '';
        return `${rfcMessageId}#${accountId}:${folder}:${imapUid || Date.now()}${contentSuffix}`;
    }

async function parseRawEmailPayload({ raw, account, folder, imapUid, identity }) {
        const parsed = await simpleParser(raw);
        const subject = parsed.subject || '(No Subject)';
        const receivedAt = parsed.date || new Date();

        let from = 'unknown';
        let fromName = '';
        if (parsed.from) {
            from = parsed.from.value[0]?.address || parsed.from.text;
            fromName = parsed.from.value[0]?.name || '';
        }

        const direction = isSentFolder(folder) ? 'outgoing' : 'incoming';
        const recipientFields = extractRecipientFields({
            parsed,
            accountEmail: account.email,
            direction,
        });

        const body = parsed.text || '';
        const htmlBody = parsed.html || parsed.textAsHtml || null;
        const preview = (parsed.html
            ? stripHtmlTags(parsed.html)
            : normalizePlainPreview(body)).substring(0, 200).trim();
        const rfcMessageId = parsed.messageId || null;
        const sourceContentHash = crypto.createHash('sha256')
            .update(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || '')))
            .digest('hex');
        const generatedMessageId = this.buildGeneratedMessageId({
            accountId: account.id,
            folder,
            imapUid,
            identity,
            sourceContentHash,
        });

        const attachmentData = [];
        const hasAttachment = parsed.attachments && parsed.attachments.length > 0;
        if (hasAttachment) {
            for (const att of parsed.attachments) {
                const content = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content || '');
                attachmentData.push({
                    filename: att.filename || 'unnamed',
                    size: att.size,
                    contentType: att.contentType,
                    isInline: att.contentDisposition === 'inline' || Boolean(att.related) || Boolean(att.cid),
                    _content: content,
                });
            }
        }

        return {
            accountId: account.id,
            folder,
            imapUid,
            rfcMessageId,
            messageId: rfcMessageId || generatedMessageId,
            rfcInReplyTo: normalizeHeaderReferences(parsed.inReplyTo),
            rfcReferences: normalizeHeaderReferences(parsed.references),
            from,
            fromName,
            to: recipientFields.to,
            cc: recipientFields.cc,
            bcc: recipientFields.bcc,
            recipientInfoIncomplete: recipientFields.recipientInfoIncomplete,
            recipientInfoReason: recipientFields.recipientInfoReason,
            subject,
            body,
            htmlBody,
            rawHtmlBody: htmlBody,
            preview,
            receivedAt,
            hasAttachment: Boolean(hasAttachment),
            attachments: attachmentData,
            direction,
            _sourceContentHash: sourceContentHash,
        };
    }

async function hasAnyUidClaimForEmail(emailId, options = {}) {
        const normalizedEmailId = Number.parseInt(String(emailId ?? ''), 10);
        if (!Number.isFinite(normalizedEmailId) || normalizedEmailId <= 0) return true;

        const query = {
            where: { emailId: normalizedEmailId },
            attributes: ['id'],
        };
        if (options.transaction) {
            query.transaction = options.transaction;
            query.lock = options.transaction.LOCK.UPDATE;
        }
        const claim = await EmailImapUidClaim.findOne(query);
        return Boolean(claim);
    }

async function findLegacyUnknownUidCandidate(identity) {
        if (!identity?.uidValidityKnown) return null;

        const claim = await EmailImapUidClaim.findOne({
            where: {
                accountId: identity.accountId,
                folder: identity.folder,
                uidValidityKnown: false,
                imapUid: identity.imapUid,
            },
        });
        if (!claim?.emailId) return null;

        const email = await Email.findByPk(claim.emailId);
        return email ? { claim, email } : null;
    }

function isUniqueMessageIdConflict(error) {
        if (!error) return false;
        if (error.name === 'SequelizeUniqueConstraintError') return true;
        const message = String(error.message || '');
        return message.includes('Emails_messageId_key') || message.includes('messageId') && message.includes('unique');
    }

async function ensureUidClaimForExisting(identity, emailId, options = {}) {
        if (!identity) return null;
        const where = buildClaimWhere(identity);
        if (!where) return null;
        const bind = async transaction => {
            const [, created] = await EmailImapUidClaim.findOrCreate({
                where,
                defaults: {
                    accountId: identity.accountId,
                    folder: identity.folder,
                    mailboxFingerprint: identity.mailboxFingerprint,
                    uidValidity: identity.uidValidity,
                    uidValidityKnown: identity.uidValidityKnown,
                    imapUid: identity.imapUid,
                    emailId,
                },
                transaction,
            });

            let claim = await EmailImapUidClaim.findOne({
                where,
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!claim) {
                throw new Error(`UID claim missing after creation for accountId=${identity.accountId}`);
            }
            if (claim.emailId) return { claim, mutated: Boolean(created) };

            const [updatedCount] = await EmailImapUidClaim.update(
                { emailId },
                {
                    where: { id: claim.id, emailId: { [Op.is]: null } },
                    transaction,
                },
            );
            claim = await EmailImapUidClaim.findOne({
                where,
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (updatedCount !== 1 && !claim?.emailId) {
                throw new Error(`UID claim owner race unresolved for accountId=${identity.accountId}`);
            }
            if (!claim?.emailId) {
                throw new Error(`UID claim could not be bound for accountId=${identity.accountId}`);
            }
            return { claim, mutated: Boolean(created || updatedCount === 1) };
        };

        if (options.transaction) {
            const { claim } = await bind(options.transaction);
            return claim;
        }
        const { claim, mutated } = await sequelize.transaction(bind);
        if (mutated && claim?.emailId) {
            setImmediate(() => {
                this._clearBodyBackfillSkip?.(claim.emailId);
            });
        }
        return claim;
    }

async function bindUidClaimToExisting(identity, candidate, payload = null, options = {}) {
        const matchMode = options.matchMode || UID_CLAIM_MATCH_MODES.STRICT;
        if (![UID_CLAIM_MATCH_MODES.STRICT, UID_CLAIM_MATCH_MODES.OUTGOING_SENT_COPY].includes(matchMode)) {
            throw new Error(`Unsupported UID claim match mode: ${matchMode}`);
        }
        if (matchMode === UID_CLAIM_MATCH_MODES.OUTGOING_SENT_COPY && !payload) {
            throw new Error('Outgoing sent-copy UID claim binding requires payload');
        }

        const owner = await sequelize.transaction(async transaction => {
            if (matchMode === UID_CLAIM_MATCH_MODES.OUTGOING_SENT_COPY) {
                const lockedCandidate = await Email.findByPk(candidate?.id, {
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                });
                if (!lockedCandidate || !await this.isOutgoingSentCopyMatch(lockedCandidate, payload)) {
                    throw new Error(`UID claim owner mismatch for emailId=${candidate?.id || 'unknown'}`);
                }
                if (await this.hasAnyUidClaimForEmail(lockedCandidate.id, { transaction })) {
                    const error = new Error(
                        `Outgoing sent-copy canonical already has a UID claim for emailId=${lockedCandidate.id}`,
                    );
                    error.code = OUTGOING_SENT_COPY_CLAIM_EXISTS;
                    throw error;
                }
            }

            const claim = await this.ensureUidClaimForExisting(identity, candidate.id, { transaction });
            const ownerId = Number.parseInt(String(claim?.emailId || ''), 10);
            if (!Number.isFinite(ownerId) || ownerId <= 0) {
                throw new Error(`UID claim has no valid owner for accountId=${identity?.accountId}`);
            }

            const owner = await Email.findByPk(ownerId, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!owner) {
                throw new Error(`UID claim owner email not found: ${ownerId}`);
            }
            if (payload && !(await this.matchesUidClaimCandidate(owner, payload, matchMode, { transaction }))) {
                throw new Error(`UID claim owner mismatch for emailId=${ownerId}`);
            }

            if (matchMode === UID_CLAIM_MATCH_MODES.OUTGOING_SENT_COPY && payload) {
                const emailImapUid = toEmailImapUid(payload.imapUid);
                const updates = {};
                if (emailImapUid && String(owner.imapUid || '') !== String(emailImapUid)) {
                    updates.imapUid = emailImapUid;
                }
                if (Object.keys(updates).length > 0) {
                    await owner.update(updates, { transaction });
                }
            } else if (options.syncSourceLocation && payload) {
                const wasMovedByAI = owner.spamAnalyzed
                    && owner.spamAnalysisResult?.isLegitimate === true
                    && (owner.folder === 'INBOX' || owner.folder === '收件箱');
                if (wasMovedByAI) {
                    console.log(`[IMAP Sync] Preserved AI inbox move for emailId=${owner.id}`);
                } else {
                    const emailImapUid = toEmailImapUid(payload.imapUid);
                    const updates = {};
                    if (owner.folder !== payload.folder) updates.folder = payload.folder;
                    if (emailImapUid && String(owner.imapUid || '') !== String(emailImapUid)) {
                        updates.imapUid = emailImapUid;
                    }
                    if (Object.keys(updates).length > 0) {
                        await owner.update(updates, { transaction });
                    }
                }
            }
            return owner;
        });
        if (owner?.id) {
            setImmediate(() => {
                this._clearBodyBackfillSkip?.(owner.id);
            });
        }
        return owner;
    }

async function claimOrReturnExisting(identity, candidate, payload, options = {}) {
        const matchMode = options.matchMode || UID_CLAIM_MATCH_MODES.STRICT;
        if (!candidate || !(await this.matchesUidClaimCandidate(candidate, payload, matchMode))) {
            throw new Error(`Existing message identity mismatch for emailId=${candidate?.id || 'unknown'}`);
        }
        if (!identity) return candidate;
        return this.bindUidClaimToExisting(identity, candidate, payload, options);
    }

async function resolveExistingMessage(payload, identity) {
        const legacyCandidate = await this.findLegacyUnknownUidCandidate(identity);
        if (legacyCandidate && (await this.isStrictParsedMessageMatch(legacyCandidate.email, payload))) {
            const owner = await this.bindUidClaimToExisting(identity, legacyCandidate.email, payload);
            return { status: 'existing', email: owner };
        }

        if (payload.rfcMessageId) {
            const collision = await Email.findOne({ where: { messageId: payload.rfcMessageId } });
            if (collision) {
                const strictMatch = await this.isStrictParsedMessageMatch(collision, payload);
                if (strictMatch) {
                    const owner = await this.claimOrReturnExisting(identity, collision, payload, {
                        syncSourceLocation: collision.folder !== payload.folder,
                    });
                    return { status: 'existing', email: owner };
                }

                if (
                    identity
                    && await this.isOutgoingSentCopyMatch(collision, payload)
                    && !(await this.hasAnyUidClaimForEmail(collision.id))
                ) {
                    try {
                        const owner = await this.claimOrReturnExisting(identity, collision, payload, {
                            matchMode: UID_CLAIM_MATCH_MODES.OUTGOING_SENT_COPY,
                        });
                        return { status: 'existing', email: owner };
                    } catch (error) {
                        if (error.code !== OUTGOING_SENT_COPY_CLAIM_EXISTS) throw error;
                    }
                }

                const derived = this.buildDerivedMessageId({
                    rfcMessageId: payload.rfcMessageId,
                    accountId: payload.accountId,
                    folder: payload.folder,
                    imapUid: payload.imapUid,
                    identity,
                    sourceContentHash: payload._sourceContentHash,
                });
                const derivedExists = await Email.findOne({ where: { messageId: derived } });
                if (derivedExists) {
                    const owner = await this.claimOrReturnExisting(identity, derivedExists, payload);
                    return { status: 'existing', email: owner };
                }
                return { status: 'new', messageId: derived };
            }
            return { status: 'new', messageId: payload.rfcMessageId };
        }

        const existing = await Email.findOne({ where: { messageId: payload.messageId } });
        if (existing) {
            const owner = await this.claimOrReturnExisting(identity, existing, payload);
            return { status: 'existing', email: owner };
        }
        return { status: 'new', messageId: payload.messageId };
    }

async function resetReplyChainIfNeeded({ accountId, from, subject, transaction }) {
        const replyPrefixes = ['Re:', 'RE:', 'Fwd:', 'FW:', '回复：', '回覆：'];
        const isReplyBySubject = replyPrefixes.some(prefix => subject.startsWith(prefix));
        if (!isReplyBySubject) return;

        let baseSubject = subject;
        for (const prefix of replyPrefixes) {
            while (baseSubject.startsWith(prefix)) {
                baseSubject = baseSubject.substring(prefix.length).trim();
            }
        }

        const potentialSubjects = [
            baseSubject,
            `Re: ${baseSubject}`,
            `RE: ${baseSubject}`,
        ];

        const updatedCount = await Email.update(
            { isReplied: false },
            {
                where: {
                    accountId,
                    to: { [Op.like]: `%${from}%` },
                    subject: { [Op.in]: potentialSubjects },
                    isReplied: true,
                    direction: 'outgoing',
                },
                transaction,
            }
        );

        if (updatedCount[0] > 0) {
            console.log(`[IMAP Sync] Reset isReplied on ${updatedCount[0]} email(s) accountId=${accountId}`);
        }
    }

async function recordNewEmailNotificationFacts(newEmail, payload, ingestContext, transaction) {
        if (payload.direction !== 'incoming') return { status: 'outgoing' };

        return this.botNotificationSavepoint.runNotificationSavepoint({
            transaction,
            operation: 'imap_ingress',
            emailId: newEmail.id,
            accountId: payload.accountId,
            callback: async notificationTransaction => {
                const factResult = await this.botNotificationEventService.recordIngressFact({
                    emailId: newEmail.id,
                    accountId: payload.accountId,
                    source: ingestContext.source,
                    windowKind: ingestContext.windowKind,
                    notificationEligibility: ingestContext.notificationEligibility,
                    transaction: notificationTransaction,
                });

                if (!isInboxFolder(payload.folder)) {
                    return { status: 'fact_recorded', factResult };
                }

                const eventResult = await this.botNotificationEventService.recordInboxEntry({
                    emailId: newEmail.id,
                    accountId: payload.accountId,
                    entryType: 'direct_inbox',
                    transaction: notificationTransaction,
                });
                return { status: 'inbox_evaluated', factResult, eventResult };
            },
        });
    }

async function createEmailWithTicketAndClaim(
        payload,
        identity,
        messageId,
        ingestContext = createIngestContext(),
    ) {
        const { IN_SCOPE_FOLDERS } = require('../../utils/inScope');
        const { EmailTicket } = require('../../models');
        const normalizedIngestContext = createIngestContext(ingestContext);
        if (payload?.hasAttachment && !payload._attachmentStagingId) {
            payload._attachmentStagingId = this.attachmentStaging.createManifestId();
        }

        for (const attachment of payload.attachments || []) {
            if (Buffer.isBuffer(attachment._content)) attachment._preparedHash = await digest(attachment._content);
        }
        // Externalize inline raster images BEFORE opening the DB transaction so sharp
        // decode / disk fsync never holds PostgreSQL row locks. Strictly fail-open.
        let effectiveHtmlBody = payload.htmlBody;
        let externalizedRefs = [];
        if (effectiveHtmlBody && isInlineImageWriteEnabled()) {
            try {
                const extResult = await externalizeInlineImagesInHtml(effectiveHtmlBody);
                if (extResult.status === 'rewritten') {
                    effectiveHtmlBody = extResult.htmlBody;
                    externalizedRefs = extResult.refs;
                } else if (extResult.status === 'aborted') {
                    console.warn(`[IMAP Sync] Inline image externalization aborted for messageId=${messageId}: ${extResult.reason}`);
                }
            } catch (extErr) {
                console.warn(`[IMAP Sync] Inline image externalization failed open for messageId=${messageId}: ${extErr.message}`);
            }
        }

        return sequelize.transaction(async (transaction) => {
            if (payload._attachmentStagingId) {
                await this.acquireAttachmentTransactionLock(payload._attachmentStagingId, transaction);
            }
            await this.persistParsedAttachments(payload);

            const newEmail = await Email.create({
                messageId,
                rfcInReplyTo: payload.rfcInReplyTo,
                rfcReferences: payload.rfcReferences,
                accountId: payload.accountId,
                folder: payload.folder,
                from: payload.from,
                fromName: payload.fromName,
                to: payload.to,
                cc: payload.cc,
                bcc: payload.bcc,
                recipientInfoIncomplete: payload.recipientInfoIncomplete,
                recipientInfoReason: payload.recipientInfoReason,
                subject: payload.subject,
                body: payload.body,
                htmlBody: effectiveHtmlBody,
                preview: payload.preview,
                receivedAt: payload.receivedAt,
                isRead: false,
                hasAttachment: payload.hasAttachment,
                attachments: payload.attachments,
                status: 'pending',
                direction: payload.direction,
                imapUid: toEmailImapUid(payload.imapUid),
            }, { transaction });

            if (externalizedRefs.length > 0 && EmailInlineImageRef?.bulkCreate) {
                await EmailInlineImageRef.bulkCreate(
                    externalizedRefs.map((ref) => ({
                        refId: ref.refId,
                        emailId: newEmail.id,
                        storageVersion: ref.storageVersion || 1,
                        sha256: ref.sha256,
                        mimeType: ref.mimeType,
                        ext: ref.ext,
                        sizeBytes: ref.sizeBytes,
                        width: ref.width ?? null,
                        height: ref.height ?? null,
                    })),
                    { transaction }
                );
            }

            if (identity) {
                const claim = await this.ensureUidClaimForExisting(identity, newEmail.id, { transaction });
                if (!claim || String(claim.emailId) !== String(newEmail.id)) {
                    throw new Error(`UID claim already belongs to emailId=${claim?.emailId || 'unknown'}`);
                }
            }

            if (IN_SCOPE_FOLDERS.includes(payload.folder)) {
                await EmailTicket.create({
                    emailId: newEmail.id,
                    receivedAt: payload.receivedAt,
                    status: 'open'
                }, { transaction });

                try {
                    await this.resetReplyChainIfNeeded({
                        accountId: payload.accountId,
                        from: payload.from,
                        subject: payload.subject,
                        transaction,
                    });
                } catch (replyChainErr) {
                    console.error('[IMAP Sync] Reply chain detection error:', replyChainErr.message);
                }
            }

            await this.recordNewEmailNotificationFacts(
                newEmail,
                payload,
                normalizedIngestContext,
                transaction,
            );

            return newEmail;
        });
    }

async function processMessageWithOutcome(item, account, folder, options = {}) {
        const { raw, imapUid } = this.extractRawMessage(item);
        const identity = buildUidIdentity({ account, folder, imapUid, uidContext: options.uidContext });
        const ingestContext = createIngestContext(options.ingestContext);
        const uid = imapUid || null;
        let payload = null;
        let effectiveIdentity = identity;
        let attachmentFilesOwned = false;
        const cleanupUnownedAttachments = async () => {
            if (!payload || attachmentFilesOwned) return;
            try {
                const cleanup = await this.discardParsedAttachments(payload);
                if (cleanup.failed > 0) {
                    console.error(`[IMAP Attachment Staging] Deferred cleanup required for ${cleanup.failed} file(s)`);
                }
            } catch (error) {
                console.error('[IMAP Attachment Staging] Cleanup failed:', error?.message || error);
            }
        };

        try {
            if (options.uidContext?.uidValidityKnown && !uid) {
                return { status: 'failed', uid: null, error: 'missing_uid' };
            }

            if (!raw) {
                return { status: 'failed', uid, error: 'missing_raw_message' };
            }

            const existingClaim = await this.findUidClaim(identity);
            if (identity?.uidValidityKnown && existingClaim?.emailId) {
                return { status: 'existing', uid, emailId: existingClaim.emailId };
            }

            let unknownUidCandidate = null;
            if (identity && !identity.uidValidityKnown) {
                if (existingClaim?.emailId) {
                    unknownUidCandidate = await Email.findByPk(existingClaim.emailId);
                } else {
                    unknownUidCandidate = await Email.findOne({
                        where: {
                            accountId: account.id,
                            folder,
                            imapUid: identity.imapUid,
                        },
                    });
                }
            }

            payload = await this.parseRawEmailPayload({ raw, account, folder, imapUid, identity });
            if (unknownUidCandidate) {
                if (await this.isStrictParsedMessageMatch(unknownUidCandidate, payload)) {
                    const owner = await this.bindUidClaimToExisting(identity, unknownUidCandidate, payload);
                    return { status: 'existing', uid, emailId: owner.id };
                }
                effectiveIdentity = null;
            }

            const existingResolution = await this.resolveExistingMessage(payload, effectiveIdentity);
            if (existingResolution.status === 'existing') {
                await cleanupUnownedAttachments();
                return { status: 'existing', uid, emailId: existingResolution.email?.id };
            }

            try {
                const newEmail = await this.createEmailWithTicketAndClaim(
                    payload,
                    effectiveIdentity,
                    existingResolution.messageId,
                    ingestContext,
                );
                attachmentFilesOwned = true;
                await this.finalizeParsedAttachments(payload);
                this.processIncomingEmailAutomations(newEmail, payload.from, { account });

                if (process.env.IMAP_SYNC_VERBOSE === 'true') {
                    console.log(`[IMAP Sync] Saved email id=${newEmail.id} folder=${folder}`);
                }
                return { status: 'saved', uid, emailId: newEmail.id };
            } catch (err) {
                const racedClaim = await this.findUidClaim(effectiveIdentity);
                if (racedClaim?.emailId) {
                    const owner = await this.bindUidClaimToExisting(
                        effectiveIdentity,
                        { id: racedClaim.emailId },
                        payload,
                    );
                    await cleanupUnownedAttachments();
                    return { status: 'existing', uid, emailId: owner.id };
                }
                if (this.isUniqueMessageIdConflict(err)) {
                    const racedEmail = await Email.findOne({ where: { messageId: existingResolution.messageId || payload.messageId } });
                    if (racedEmail) {
                        const owner = await this.claimOrReturnExisting(effectiveIdentity, racedEmail, payload);
                        await cleanupUnownedAttachments();
                        return { status: 'existing', uid, emailId: owner.id };
                    }
                }
                throw err;
            }
        } catch (error) {
            await cleanupUnownedAttachments();
            console.error('[IMAP Sync] Parse error:', error.message);
            return { status: 'failed', uid, error: error.message };
        }
    }

async function processMessage(item, account, folder, options = {}) {
        const outcome = await this.processMessageWithOutcome(item, account, folder, options);
        return outcome.status === 'saved';
    }

module.exports = {
    ...require('./messageMatching'),
    ...require('./attachmentMethods'),
    getUploadsFilenameFromPath,
    areAllAttachmentFilesPresent,
    getEmailSourceUid,
    getLatestEmailUidClaimSnapshot,
    findEmailUidByMessageIdDetailed,
    findEmailUidByMessageId,
    resolveSourceUidForEmailDetailed,
    resolveSourceUidForEmail,
    assertFetchedMessageMatches,
    fetchAttachmentsForEmail,
    _fetchAttachmentsWithSourceLock,
    fetchBodyForEmail,
    _fetchBodyWithSourceLock,
    extractRawMessage,
    buildGeneratedMessageId,
    buildDerivedMessageId,
    parseRawEmailPayload,
    hasAnyUidClaimForEmail,
    findLegacyUnknownUidCandidate,
    isUniqueMessageIdConflict,
    ensureUidClaimForExisting,
    bindUidClaimToExisting,
    claimOrReturnExisting,
    resolveExistingMessage,
    resetReplyChainIfNeeded,
    recordNewEmailNotificationFacts,
    createEmailWithTicketAndClaim,
    processMessageWithOutcome,
    processMessage,
};
