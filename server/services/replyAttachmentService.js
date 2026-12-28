const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
    canonicalUploadMime,
    extensionToUploadMime,
    validateUploadBuffer,
} = require('../utils/uploadContentValidation');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MAX_SNIFF_BYTES = 4096;

class AttachmentValidationError extends Error {
    constructor(message, code = 'INVALID_ATTACHMENT') {
        super(message);
        this.name = 'AttachmentValidationError';
        this.status = 400;
        this.code = code;
    }
}

function invalidAttachment(message = '附件资源无效', code = 'INVALID_ATTACHMENT') {
    return new AttachmentValidationError(message, code);
}

function parseManagedResource(resource) {
    if (typeof resource !== 'string' || !resource || /[?#]/.test(resource)) {
        throw invalidAttachment();
    }

    let encodedName;
    if (resource.startsWith('uploads/')) {
        encodedName = resource.slice('uploads/'.length);
    } else if (resource.startsWith('/api/uploads/')) {
        encodedName = resource.slice('/api/uploads/'.length);
    } else {
        throw invalidAttachment();
    }

    let storedName;
    try {
        storedName = decodeURIComponent(encodedName);
    } catch {
        throw invalidAttachment();
    }

    if (
        !storedName
        || storedName === '.'
        || storedName === '..'
        || storedName.includes('\0')
        || storedName.includes('/')
        || storedName.includes('\\')
        || path.basename(storedName) !== storedName
    ) {
        throw invalidAttachment();
    }

    return storedName;
}

function sanitizeDisplayFilename(filename, storedName) {
    const raw = typeof filename === 'string' ? filename.replace(/\0/g, '') : '';
    const basename = raw.split(/[\\/]/).pop()?.trim();
    return basename || storedName;
}

function isCompatibleExtension(filename, detectedMime) {
    const ext = path.extname(filename).toLowerCase();
    const declaredMime = extensionToUploadMime(ext);
    if (!declaredMime) return false;

    if (detectedMime === 'application/ole') {
        return ['application/msword', 'application/vnd.ms-excel'].includes(declaredMime);
    }
    if (detectedMime === 'application/zip') {
        return [
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ].includes(declaredMime);
    }
    if (detectedMime === 'audio/mpeg') return declaredMime === 'audio/mpeg';
    if (detectedMime === 'audio/wav') return declaredMime === 'audio/wav';
    return declaredMime === detectedMime;
}

function closeFileDescriptors(records) {
    for (const record of records) {
        try { fs.closeSync(record.fd); } catch { /* already closed */ }
    }
}

function resolveOneAttachment(descriptor, uploadsRoot) {
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
        throw invalidAttachment();
    }

    const storedName = parseManagedResource(descriptor.path);
    const displayName = sanitizeDisplayFilename(descriptor.filename, storedName);
    const targetPath = path.resolve(uploadsRoot, storedName);
    if (path.dirname(targetPath) !== uploadsRoot) throw invalidAttachment();

    let fileStat;
    let realPath;
    try {
        fileStat = fs.lstatSync(targetPath);
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw invalidAttachment();
        realPath = fs.realpathSync(targetPath);
    } catch (error) {
        if (error instanceof AttachmentValidationError) throw error;
        throw invalidAttachment();
    }

    if (realPath !== targetPath || path.dirname(realPath) !== uploadsRoot) {
        throw invalidAttachment();
    }

    let fd;
    try {
        fd = fs.openSync(targetPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ATTACHMENT_BYTES) {
            throw invalidAttachment('附件大小无效', 'INVALID_ATTACHMENT_SIZE');
        }

        const sample = Buffer.alloc(Math.min(MAX_SNIFF_BYTES, stat.size));
        const bytesRead = fs.readSync(fd, sample, 0, sample.length, 0);
        const validation = validateUploadBuffer(sample.subarray(0, bytesRead), {
            filename: displayName,
            mimetype: '',
            kind: 'attachment',
        });
        if (
            !validation.ok
            || !isCompatibleExtension(storedName, validation.detected.mime)
            || !isCompatibleExtension(displayName, validation.detected.mime)
        ) {
            throw invalidAttachment(
                validation.error || '附件内容与文件类型不匹配',
                'UNSUPPORTED_ATTACHMENT_CONTENT'
            );
        }

        return {
            fd,
            filename: displayName,
            storedPath: `uploads/${storedName}`,
            size: stat.size,
            contentType: canonicalUploadMime(validation.detected.mime, displayName),
        };
    } catch (error) {
        if (Number.isInteger(fd)) {
            try { fs.closeSync(fd); } catch { /* already closed */ }
        }
        if (error instanceof AttachmentValidationError) throw error;
        throw invalidAttachment();
    }
}

function resolveReplyAttachments(descriptors = []) {
    if (!Array.isArray(descriptors)) throw invalidAttachment('附件列表无效');
    if (descriptors.length > MAX_ATTACHMENTS) {
        throw invalidAttachment('附件数量超过限制（最多 10 个）', 'TOO_MANY_ATTACHMENTS');
    }
    if (descriptors.length === 0) return [];

    const uploadsRoot = fs.realpathSync(UPLOADS_DIR);
    const records = [];
    try {
        let totalBytes = 0;
        for (const descriptor of descriptors) {
            const record = resolveOneAttachment(descriptor, uploadsRoot);
            records.push(record);
            totalBytes += record.size;
            if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
                throw invalidAttachment(
                    `附件总大小超过限制（每封邮件最多 ${MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024)}MB）`,
                    'ATTACHMENTS_TOTAL_TOO_LARGE',
                );
            }
        }

        return records.map(record => ({
            filename: record.filename,
            content: fs.createReadStream(null, {
                fd: record.fd,
                autoClose: true,
                start: 0,
            }),
            size: record.size,
            contentType: record.contentType,
            storedPath: record.storedPath,
        }));
    } catch (error) {
        closeFileDescriptors(records);
        if (error instanceof AttachmentValidationError) throw error;
        throw invalidAttachment();
    }
}

function closeTrustedReplyAttachments(attachments) {
    if (!Array.isArray(attachments)) return;
    attachments.forEach(attachment => {
        if (attachment?.content && typeof attachment.content.destroy === 'function') {
            attachment.content.destroy();
        }
    });
}

function parseManagedInlineSource(source) {
    const value = String(source || '');
    const apiMarker = '/api/uploads/';
    const legacyMarker = '/uploads/';
    const marker = value.startsWith(apiMarker)
        ? apiMarker
        : value.startsWith(legacyMarker) ? legacyMarker : null;
    if (!marker) return null;
    if (value.includes('#')) throw invalidAttachment('内联图片资源无效', 'INVALID_INLINE_IMAGE');

    const sourcePath = value.split('?')[0];
    const encodedName = sourcePath.slice(marker.length);
    let filename;
    try {
        filename = decodeURIComponent(encodedName);
    } catch {
        throw invalidAttachment('内联图片资源无效', 'INVALID_INLINE_IMAGE');
    }
    return {
        resource: marker === apiMarker ? sourcePath : `uploads/${encodedName}`,
        filename,
    };
}

function resolveInlineReplyImages(htmlContent) {
    if (!htmlContent) return { html: htmlContent, attachments: [] };

    const attachments = [];
    try {
        const html = String(htmlContent).replace(
            /<img\b[^>]*\bsrc=(["'])(.*?)\1[^>]*>/gi,
            (match, quote, source) => {
                const managed = parseManagedInlineSource(source);
                if (!managed) return match;

                const [attachment] = resolveReplyAttachments([{
                    filename: managed.filename,
                    path: managed.resource,
                }]);
                if (!attachment.contentType.startsWith('image/')) {
                    closeTrustedReplyAttachments([attachment]);
                    throw invalidAttachment(
                        '内联资源必须是受支持的图片',
                        'UNSUPPORTED_INLINE_IMAGE'
                    );
                }

                const cid = crypto.randomBytes(8).toString('hex');
                attachments.push({
                    ...attachment,
                    cid,
                    contentDisposition: 'inline',
                });
                return match.replace(`${quote}${source}${quote}`, `${quote}cid:${cid}${quote}`);
            }
        );
        return { html, attachments };
    } catch (error) {
        closeTrustedReplyAttachments(attachments);
        throw error;
    }
}

module.exports = {
    AttachmentValidationError,
    MAX_ATTACHMENT_BYTES,
    MAX_TOTAL_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS,
    closeTrustedReplyAttachments,
    resolveInlineReplyImages,
    resolveReplyAttachments,
};
