'use strict';

const crypto = require('crypto');
const path = require('path');
const { EmailInlineImageRef } = require('../models');
const {
    MAX_OUTBOUND_MIME_BYTES,
    decodeStrictBase64,
    estimateOutboundMimeBytes,
    validateRasterImageBuffer,
} = require('./mailInlineImageValidator');
const {
    isInlineImageWriteEnabled,
    readVerifiedObject,
    writeImmutableObject,
} = require('./mailInlineImageStore');
const {
    InlineImageOutboundError,
    parseRasterDataUri,
    extractMailInlineRefIdFromSrc,
    extractReferencedMailInlineRefIds,
    buildMailInlineImageUrl,
    replaceAttributeValuePreservingNameAndQuote,
    scanImgSrcAttributes,
    applyAttributeReplacements,
    assertCleanOutboundPayload,
} = require('./mailInlineImageHtml');
const { verifyFlatUploadProvenance } = require('./uploadedMediaProvenanceService');
const {
    AttachmentValidationError,
    resolveReplyAttachments,
    closeTrustedReplyAttachments,
} = require('./replyAttachmentService');

function collectOriginalEmailAttachmentNames(originalEmail) {
    const names = new Set();
    const list = Array.isArray(originalEmail?.attachments) ? originalEmail.attachments : [];
    for (const att of list) {
        const rawPath = String(att?.path || att?.storedPath || '').trim();
        if (!rawPath) continue;
        const cleanPath = rawPath.split('?')[0].split('#')[0];
        const base = path.basename(cleanPath);
        if (base && base !== '.' && base !== '..') {
            names.add(base);
        }
    }
    return names;
}

function parseFlatManagedUploadSrc(rawSrc) {
    const value = String(rawSrc || '').trim();
    if (!value) return null;

    // Strip optional same-host or relative prefix ONLY for `/api/uploads/...` or `/uploads/...`
    let pathname = null;
    if (value.startsWith('/api/uploads/')) {
        pathname = value.split('?')[0];
    } else if (value.startsWith('/uploads/')) {
        pathname = value.split('?')[0];
    } else {
        return null;
    }

    if (value.includes('#')) {
        throw new InlineImageOutboundError('内联图片资源路径无效', {
            statusCode: 400,
            code: 'INVALID_INLINE_IMAGE',
        });
    }

    // Do not treat `/api/uploads/mail-inline/<uuid>` as a flat upload
    if (pathname.startsWith('/api/uploads/mail-inline/')) {
        return null;
    }

    const marker = pathname.startsWith('/api/uploads/') ? '/api/uploads/' : '/uploads/';
    const encodedName = pathname.slice(marker.length);
    let storedName;
    try {
        storedName = decodeURIComponent(encodedName);
    } catch {
        throw new InlineImageOutboundError('内联图片资源名称无效', {
            statusCode: 400,
            code: 'INVALID_INLINE_IMAGE',
        });
    }

    if (
        !storedName
        || storedName === '.'
        || storedName === '..'
        || storedName.includes('/')
        || storedName.includes('\\')
        || storedName.includes('\0')
        || path.basename(storedName) !== storedName
    ) {
        throw new InlineImageOutboundError('内联图片资源路径非法', {
            statusCode: 400,
            code: 'INVALID_INLINE_IMAGE',
        });
    }

    return {
        storedName,
        resource: marker === '/api/uploads/' ? pathname : `uploads/${encodedName}`,
    };
}

function readStreamToBuffer(readable) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        readable.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        readable.on('error', reject);
        readable.on('end', () => resolve(Buffer.concat(chunks)));
    });
}

async function resolveFlatUploadImageBuffer({
    storedName,
    resource,
    actorUserId,
    allowedAttachmentNames,
    enforceProvenance,
    sourceOnly,
}) {
    let provenanceRecord = null;
    let provenanceSource = null;
    if (sourceOnly) {
        // Quoted/forwarded original email HTML may ONLY access flat uploads explicitly listed
        // in originalEmail.attachments — never arbitrary files in server/uploads/.
        if (!(allowedAttachmentNames instanceof Set) || !allowedAttachmentNames.has(storedName)) {
            throw new InlineImageOutboundError('引用内容包含未经授权的内部附件路径，已阻止发送', {
                statusCode: 403,
                code: 'QUOTED_UPLOAD_PROVENANCE_DENIED',
            });
        }
        provenanceSource = 'source_email_attachment';
    } else if (enforceProvenance) {
        const provenance = await verifyFlatUploadProvenance({
            storedName,
            actorUserId,
            allowedAttachmentNames,
        });
        if (!provenance.ok) {
            throw new InlineImageOutboundError('内嵌图片未通过上传归属校验，已阻止发送', {
                statusCode: 403,
                code: 'UPLOAD_PROVENANCE_DENIED',
                details: { reason: provenance.reason },
            });
        }
        provenanceSource = provenance.source || null;
        provenanceRecord = provenance.record || null;
    }

    let resolvedAttachments = [];
    try {
        resolvedAttachments = resolveReplyAttachments([{
            filename: storedName,
            path: resource,
        }]);
        const [att] = resolvedAttachments;
        if (!att?.contentType?.startsWith('image/')) {
            throw new InlineImageOutboundError('内联资源必须是受支持的图片', {
                statusCode: 400,
                code: 'UNSUPPORTED_INLINE_IMAGE',
            });
        }
        const buffer = Buffer.isBuffer(att.content)
            ? att.content
            : await readStreamToBuffer(att.content);
        const validated = await validateRasterImageBuffer(buffer, {
            declaredMime: att.contentType,
            strictMimeMatch: true,
        });
        if (!validated.ok) {
            throw new InlineImageOutboundError('内嵌图片校验失败，无法发送', {
                statusCode: 400,
                code: 'INVALID_INLINE_IMAGE_CONTENT',
                details: { reason: validated.reason },
            });
        }

        // P1-3 & P2-1: Bind verified ordinary upload provenance record to actual file bytes (sha256 + size).
        // Source email attachments use their own authorization path (provenanceSource === 'source_email_attachment').
        if (provenanceSource !== 'source_email_attachment' && (provenanceRecord || provenanceSource === 'uploaded_media_record')) {
            const expectedSha = typeof provenanceRecord?.sha256 === 'string'
                ? provenanceRecord.sha256.trim().toLowerCase()
                : '';
            const expectedSize = Number(provenanceRecord?.sizeBytes);
            if (
                !/^[0-9a-f]{64}$/.test(expectedSha)
                || !Number.isSafeInteger(expectedSize)
                || expectedSize <= 0
                || expectedSha !== validated.sha256
                || expectedSize !== validated.sizeBytes
            ) {
                throw new InlineImageOutboundError('内嵌图片内容与上传记录不一致，已阻止发送', {
                    statusCode: 403,
                    code: 'UPLOAD_PROVENANCE_CONTENT_MISMATCH',
                });
            }
        }

        return {
            buffer,
            sha256: validated.sha256,
            mimeType: validated.mimeType,
            ext: validated.ext,
            sizeBytes: validated.sizeBytes,
            width: validated.width,
            height: validated.height,
        };
    } catch (error) {
        if (error instanceof InlineImageOutboundError) throw error;
        if (error instanceof AttachmentValidationError) {
            throw new InlineImageOutboundError(error.message, {
                statusCode: error.status || 400,
                code: error.code || 'INVALID_INLINE_IMAGE',
            });
        }
        throw new InlineImageOutboundError('读取内嵌图片失败，已阻止发送', {
            statusCode: 400,
            code: 'INLINE_IMAGE_READ_FAILED',
        });
    } finally {
        closeTrustedReplyAttachments(resolvedAttachments);
    }
}

async function resolveMailInlineRefBuffer({
    refId,
    originalEmail,
    originalReferencedRefIds,
    uploadsRoot,
    refModel = EmailInlineImageRef,
}) {
    if (!originalEmail?.id) {
        throw new InlineImageOutboundError('当前发送场景不允许引用邮件内嵌图片', {
            statusCode: 403,
            code: 'MAIL_INLINE_REF_NOT_ALLOWED',
        });
    }
    if (!originalReferencedRefIds || !originalReferencedRefIds.has(refId)) {
        throw new InlineImageOutboundError('引用的内嵌图片不属于原邮件正文，已阻止发送', {
            statusCode: 403,
            code: 'MAIL_INLINE_REF_NOT_IN_SOURCE_HTML',
        });
    }

    const ref = await refModel.findOne({
        where: {
            refId,
            emailId: originalEmail.id,
        },
        attributes: ['refId', 'emailId', 'storageVersion', 'sha256', 'mimeType', 'ext', 'sizeBytes', 'width', 'height'],
    });
    if (!ref) {
        throw new InlineImageOutboundError('原邮件内嵌图片记录不存在或无权访问，已阻止发送', {
            statusCode: 403,
            code: 'MAIL_INLINE_REF_OWNERSHIP_MISMATCH',
        });
    }

    try {
        const obj = await readVerifiedObject({
            sha256: ref.sha256,
            ext: ref.ext,
            expectedSizeBytes: ref.sizeBytes,
            uploadsRoot,
        });
        return {
            buffer: obj.buffer,
            sha256: obj.sha256,
            mimeType: ref.mimeType,
            ext: ref.ext,
            sizeBytes: obj.sizeBytes,
            width: ref.width ?? null,
            height: ref.height ?? null,
        };
    } catch (error) {
        throw new InlineImageOutboundError('原邮件内嵌图片文件缺失或校验失败，已阻止发送', {
            statusCode: 400,
            code: 'SOURCE_INLINE_IMAGE_UNAVAILABLE',
            details: { reason: error?.code || error?.message },
        });
    }
}

/**
 * Resolve inline images inside a single HTML fragment (either user-composed OR quoted original).
 * Produces BOTH:
 * - `wireHtml` + `wireAttachments` (`cid:` inline parts for SMTP)
 * - `persistedHtml` + `persistedRefs` (independent local persistence format:
 *   new UUIDv4 `refId`s when `writeEnabled === true`, verified Data URIs when `writeEnabled === false`;
 *   NEVER `cid:`, NEVER `originalEmail`'s `refId`, NEVER query tokens!)
 */
const TRANSIENT_INLINE_DECODE_REASONS = new Set(['decode_timeout', 'decode_queue_full']);

async function resolveHtmlFragmentForOutbound(html, options = {}) {
    const {
        mode = 'user_composed', // 'user_composed' | 'quoted_original'
        actorUserId = null,
        originalEmail = null,
        allowSourceMailInlineRefs = false,
        enforceFlatUploadProvenance = true,
        writeEnabled = isInlineImageWriteEnabled(),
        uploadsRoot,
        refModel = EmailInlineImageRef,
        validateRasterImageBufferImpl = validateRasterImageBuffer,
        sharedState = null,
    } = options;

    if (typeof html !== 'string' || !html) {
        return {
            wireHtml: html || '',
            persistedHtml: html || '',
            wireAttachments: [],
            persistedRefs: [],
        };
    }

    const attrs = scanImgSrcAttributes(html);
    if (attrs.length === 0) {
        return {
            wireHtml: html,
            persistedHtml: html,
            wireAttachments: [],
            persistedRefs: [],
        };
    }

    const allowedAttachmentNames = collectOriginalEmailAttachmentNames(originalEmail);
    const originalReferencedRefIds = originalEmail?.htmlBody
        ? extractReferencedMailInlineRefIds(originalEmail.htmlBody)
        : new Set();

    if (allowSourceMailInlineRefs && originalEmail?.id && process.env.MAIL_INLINE_HISTORY_READ_ENABLED==='true') {
        const projection=await require('./historyProjection').select(originalEmail,'inline');
        if (projection) for (const ref of extractReferencedMailInlineRefIds(projection)) originalReferencedRefIds.add(ref);
    }
    const cidBySha = sharedState?.cidBySha || new Map();
    const persistedRefBySha = sharedState?.persistedRefBySha || new Map();
    const wireAttachments = sharedState?.wireAttachments || [];
    const wireReplacements = [];
    const persistedReplacements = [];

    for (const attr of attrs) {
        const rawSrc = attr.value;
        const mailInlineRefId = extractMailInlineRefIdFromSrc(rawSrc);

        let imageAsset = null;
        if (mailInlineRefId) {
            if (mode === 'user_composed' && !allowSourceMailInlineRefs) {
                throw new InlineImageOutboundError('正文不允许直接引用站内邮件内嵌图片地址', {
                    statusCode: 403,
                    code: 'MAIL_INLINE_REF_FORBIDDEN_IN_USER_CONTENT',
                });
            }
            imageAsset = await resolveMailInlineRefBuffer({
                refId: mailInlineRefId,
                originalEmail,
                originalReferencedRefIds,
                uploadsRoot,
                refModel,
            });
        } else {
            const flatManaged = parseFlatManagedUploadSrc(rawSrc);
            if (flatManaged) {
                imageAsset = await resolveFlatUploadImageBuffer({
                    storedName: flatManaged.storedName,
                    resource: flatManaged.resource,
                    actorUserId,
                    allowedAttachmentNames,
                    enforceProvenance: enforceFlatUploadProvenance,
                    sourceOnly: mode === 'quoted_original',
                });
            } else {
                // P1-6: Uniformly validate and convert legacy/inline raster Data URIs
                // to standard CID inline attachments on SMTP wire (deduplicated by sha256).
                const parsedData = parseRasterDataUri(rawSrc);
                if (!parsedData) {
                    continue;
                }
                const decoded = decodeStrictBase64(parsedData.originalRawBase64);
                if (!decoded.ok) {
                    if (mode === 'quoted_original') {
                        console.warn('[Outbound Inline Image] Stripped invalid quoted_original data URI', {
                            emailId: originalEmail?.id ?? null,
                            occurrenceIndex: attr.occurrenceIndex,
                            stage: 'decode',
                            reason: decoded.reason,
                        });
                        wireReplacements.push({
                            attrStart: attr.attrStart,
                            attrEnd: attr.attrEnd,
                            replacementAttr: ' ',
                        });
                        persistedReplacements.push({
                            attrStart: attr.attrStart,
                            attrEnd: attr.attrEnd,
                            replacementAttr: ' ',
                        });
                        continue;
                    }
                    throw new InlineImageOutboundError('内嵌图片编码无效或超出单张大小限制，无法发送', {
                        statusCode: 400,
                        code: 'INVALID_INLINE_DATA_URI',
                        details: { reason: decoded.reason },
                    });
                }
                const validated = await validateRasterImageBufferImpl(decoded.buffer, {
                    declaredMime: parsedData.normalizedMime,
                    strictMimeMatch: true,
                });
                if (!validated.ok) {
                    if (mode === 'quoted_original' && !TRANSIENT_INLINE_DECODE_REASONS.has(validated.reason)) {
                        console.warn('[Outbound Inline Image] Stripped invalid quoted_original data URI', {
                            emailId: originalEmail?.id ?? null,
                            occurrenceIndex: attr.occurrenceIndex,
                            stage: 'validate',
                            reason: validated.reason,
                        });
                        wireReplacements.push({
                            attrStart: attr.attrStart,
                            attrEnd: attr.attrEnd,
                            replacementAttr: ' ',
                        });
                        persistedReplacements.push({
                            attrStart: attr.attrStart,
                            attrEnd: attr.attrEnd,
                            replacementAttr: ' ',
                        });
                        continue;
                    }
                    throw new InlineImageOutboundError('内嵌图片格式或内容校验未通过，无法发送', {
                        statusCode: 400,
                        code: 'INVALID_INLINE_IMAGE_CONTENT',
                        details: { reason: validated.reason },
                    });
                }
                imageAsset = {
                    buffer: decoded.buffer,
                    sha256: validated.sha256,
                    mimeType: validated.mimeType,
                    ext: validated.ext,
                    sizeBytes: validated.sizeBytes,
                    width: validated.width,
                    height: validated.height,
                };
            }
        }

        // 1. Wire format: ALWAYS cid: inline MIME attachment (deduplicated per sha256)
        let cid = cidBySha.get(imageAsset.sha256);
        if (!cid) {
            cid = `inline-${crypto.randomBytes(8).toString('hex')}`;
            cidBySha.set(imageAsset.sha256, cid);
            wireAttachments.push({
                filename: `${cid}.${imageAsset.ext}`,
                content: imageAsset.buffer,
                contentType: imageAsset.mimeType,
                sizeBytes: imageAsset.sizeBytes,
                cid,
                contentDisposition: 'inline',
            });
        }
        wireReplacements.push({
            attrStart: attr.attrStart,
            attrEnd: attr.attrEnd,
            replacementAttr: replaceAttributeValuePreservingNameAndQuote(attr.rawAttrSlice, `cid:${cid}`),
        });

        // 2. Local persistence format: strictly independent of originalEmail and NEVER cid:
        let persistedSrc;
        if (writeEnabled) {
            let newRef = persistedRefBySha.get(imageAsset.sha256);
            if (!newRef) {
                await writeImmutableObject(imageAsset.buffer, {
                    sha256: imageAsset.sha256,
                    ext: imageAsset.ext,
                    uploadsRoot,
                });
                newRef = {
                    refId: crypto.randomUUID(),
                    storageVersion: 1,
                    sha256: imageAsset.sha256,
                    mimeType: imageAsset.mimeType,
                    ext: imageAsset.ext,
                    sizeBytes: imageAsset.sizeBytes,
                    width: imageAsset.width ?? null,
                    height: imageAsset.height ?? null,
                };
                persistedRefBySha.set(imageAsset.sha256, newRef);
            }
            persistedSrc = buildMailInlineImageUrl(newRef.refId);
        } else {
            persistedSrc = `data:${imageAsset.mimeType};base64,${imageAsset.buffer.toString('base64')}`;
        }

        persistedReplacements.push({
            attrStart: attr.attrStart,
            attrEnd: attr.attrEnd,
            replacementAttr: replaceAttributeValuePreservingNameAndQuote(attr.rawAttrSlice, persistedSrc),
        });
    }

    const wireHtml = applyAttributeReplacements(html, wireReplacements);
    const persistedHtml = applyAttributeReplacements(html, persistedReplacements);

    return {
        wireHtml,
        persistedHtml,
        wireAttachments: sharedState ? sharedState.wireAttachments : wireAttachments,
        persistedRefs: Array.from(persistedRefBySha.values()),
    };
}

function enforceOutboundMimeBudgetAndFirewall({
    htmlBody = '',
    textBody = '',
    attachments = [],
    maxMimeBytes = MAX_OUTBOUND_MIME_BYTES,
} = {}) {
    assertCleanOutboundPayload({ htmlBody, textBody });

    const estimatedBytes = estimateOutboundMimeBytes({
        textBody,
        htmlBody,
        attachments: (attachments || []).map((att) => ({
            content: Buffer.isBuffer(att?.content) ? att.content : null,
            sizeBytes: Number.isFinite(att?.sizeBytes) ? att.sizeBytes : (Number.isFinite(att?.size) ? att.size : 0),
        })),
    });

    if (estimatedBytes > maxMimeBytes) {
        const limitMb = Math.round(maxMimeBytes / (1024 * 1024));
        const actualMb = (estimatedBytes / (1024 * 1024)).toFixed(1);
        throw new InlineImageOutboundError(
            `邮件编码后总大小约 ${actualMb}MB，超过发信上限（${limitMb}MB），请精简图片或附件后重试`,
            {
                statusCode: 413,
                code: 'OUTBOUND_MIME_TOO_LARGE',
                details: { estimatedBytes, maxMimeBytes },
            }
        );
    }

    return { estimatedBytes };
}

module.exports = {
    resolveHtmlFragmentForOutbound,
    enforceOutboundMimeBudgetAndFirewall,
};
