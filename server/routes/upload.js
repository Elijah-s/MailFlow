const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { authMiddleware } = require('../middleware/auth');
const {
    hasPermission,
    requirePermission,
    sendPermissionDenied,
    PERMISSIONS,
} = require('../middleware/permissions');
const { uploadLimiter } = require('../middleware/rateLimit');
const {
    SCOPED_ACCESS_PURPOSES,
    authenticateScopedAccessToken,
    issueScopedAccessToken,
} = require('../services/scopedAccessTokens');
const {
    canonicalUploadMime,
    extensionToUploadMime,
    isAllowedAttachmentMetadata,
    mimeToUploadExtension,
    validateUploadBuffer,
    validateUploadFile,
} = require('../utils/uploadContentValidation');
const {
    Email,
    EmailInlineImageRef,
    MailAccount,
} = require('../models');
const { pipeline } = require('stream');
const { openVerifiedObjectFd } = require('../services/mailInlineImageStore');
const { UUID_V4_OR_ANY_RE } = require('../services/mailInlineImageHtml');
const { recordUploadedMedia } = require('../services/uploadedMediaProvenanceService');
const router = express.Router();

const emailWritePermission = requirePermission(PERMISSIONS.EMAIL_WRITE);

function buildUploadFileAccessToken(req, storedName, purpose = SCOPED_ACCESS_PURPOSES.UPLOAD_FILE) {
    return issueScopedAccessToken(req.user, {
        purpose,
        resource: path.basename(storedName),
    });
}

const RESERVED_UPLOAD_DIRS = new Set(['mail-inline', 'avatars']);

function normalizeFilenameParam(value) {
    const filename = typeof value === 'string' ? value : '';
    if (!filename || filename.includes('/') || filename.includes('\\') || filename !== path.basename(filename)) {
        return null;
    }
    if (RESERVED_UPLOAD_DIRS.has(filename.toLowerCase())) {
        return null;
    }
    return filename;
}

const ALLOWED_AVATAR_EXT_PATTERN = /\.(png|jpe?g|gif|webp)$/i;

function isPublicAvatarFilename(filename) {
    return filename.startsWith('avatar_') && ALLOWED_AVATAR_EXT_PATTERN.test(filename);
}

function removeUploadedFile(filePath) {
    try {
        if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (error) {
        console.warn('[Upload] Failed to remove rejected upload:', error.message);
    }
}

function removeRequestUploads(req) {
    const files = [req?.file, ...(Array.isArray(req?.files) ? req.files : [])].filter(Boolean);
    files.forEach(file => removeUploadedFile(file.path));
}

function validateStoredUpload(file, kind) {
    const validation = validateUploadFile(file.path, {
        filename: file.originalname || file.filename,
        mimetype: file.mimetype,
        kind,
    });

    if (!validation.ok) {
        removeUploadedFile(file.path);
    }

    return validation;
}

function setDownloadHeaders(res, filename, { inline = false, cachePublic = false, sandbox = false } = {}) {
    const disposition = inline ? 'inline' : 'attachment';
    const safeName = path.basename(String(filename || 'file')).replace(/"/g, '');
    res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', cachePublic ? 'public, max-age=86400' : 'private, no-store');
    if (sandbox || inline) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    }
}

function shouldRenderInline(req, filename) {
    const disposition = typeof req.query.disposition === 'string' ? req.query.disposition : '';
    if (disposition !== 'inline') return false;
    return ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(path.extname(filename).toLowerCase());
}

async function authenticateUploadFileAccess(
    req,
    res,
    filename,
    purpose,
    onSuccess
) {
    const scopedToken = typeof req.query.access_token === 'string' ? req.query.access_token : null;
    if (scopedToken) {
        if (typeof req.query.token === 'string' && req.query.token) {
            return res.status(401).json({ error: 'URL 登录令牌已停止支持' });
        }

        try {
            const scopedUser = await authenticateScopedAccessToken(scopedToken, {
                purpose,
                resource: path.basename(filename),
            });

            req.user = scopedUser;
            if (!hasPermission(scopedUser, PERMISSIONS.EMAIL_VIEW)) {
                return sendPermissionDenied(res);
            }
            return onSuccess();
        } catch {
            return res.status(401).json({ error: '短期访问令牌无效或已过期' });
        }
    }

    return authMiddleware(req, res, (err) => {
        if (err) {
            return res.status(401).json({ error: '未授权，请先登录' });
        }
        if (!hasPermission(req.user, PERMISSIONS.EMAIL_VIEW)) {
            return sendPermissionDenied(res);
        }
        return onSuccess();
    });
}

// Ensure uploads directory exists
const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

/**
 * Decode filename from Multer's Latin-1 encoding to UTF-8
 * Multer parses multipart form filenames as Latin-1, but browsers send UTF-8
 */
function decodeFilename(filename) {
    try {
        if (typeof filename !== 'string' || !filename) return filename;

        // If the string already contains non-Latin1 characters, it's likely already decoded correctly.
        // Multer's "Latin-1" issue typically manifests as a string with only 0x00-0xFF code points.
        // eslint-disable-next-line no-control-regex -- the range deliberately matches non-Latin-1 code points
        if (/[^\u0000-\u00ff]/.test(filename)) {
            return filename;
        }

        // Convert Latin-1 bytes to UTF-8 string
        return Buffer.from(filename, 'latin1').toString('utf8');
    } catch {
        return filename;
    }
}

// Configure multer for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, UPLOADS_DIR);
    },
    filename: (req, file, cb) => {
        // Decode the original filename from Latin-1 to UTF-8
        const decodedName = decodeFilename(file.originalname);
        // Store decoded name back for later use
        file.originalname = decodedName;

        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(decodedName);
        const basename = path.basename(decodedName, ext);
        cb(null, `${uniqueSuffix}-${basename}${ext}`);
    }
});

router.post('/uploads/:filename/access-token', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), (req, res) => {
    const filename = normalizeFilenameParam(req.params.filename);
    if (!filename) {
        return res.status(400).json({ error: '文件名无效' });
    }
    res.json({
        token: buildUploadFileAccessToken(req, filename),
        expiresInSeconds: 5 * 60,
        purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
        resource: filename,
    });
});

router.post('/download/:filename/access-token', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), (req, res) => {
    const filename = normalizeFilenameParam(req.params.filename);
    if (!filename) {
        return res.status(400).json({ error: '文件名无效' });
    }
    res.json({
        token: buildUploadFileAccessToken(req, filename, SCOPED_ACCESS_PURPOSES.DOWNLOAD_FILE),
        expiresInSeconds: 5 * 60,
        purpose: SCOPED_ACCESS_PURPOSES.DOWNLOAD_FILE,
        resource: filename,
    });
});

const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENT_UPLOAD_BYTES = 25 * 1024 * 1024;

function uploadLimitError(maxBytes) {
    return `文件大小超过限制 (最大${maxBytes / (1024 * 1024)}MB)`;
}

function attachmentFileFilter(req, file, cb) {
    file.originalname = decodeFilename(file.originalname);
    if (isAllowedAttachmentMetadata(file.mimetype, file.originalname)) {
        cb(null, true);
    } else {
        cb(new Error('File type not allowed'));
    }
}

function createUpload(maxBytes) {
    return multer({
        storage,
        limits: { fileSize: maxBytes },
        fileFilter: attachmentFileFilter,
    });
}

const imageUpload = createUpload(MAX_IMAGE_UPLOAD_BYTES);
const attachmentUpload = createUpload(MAX_ATTACHMENT_UPLOAD_BYTES);

function parseHeaderFilename(value) {
    if (typeof value !== 'string' || !value) return null;
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function makeStoredFilename(originalName) {
    const decodedName = decodeFilename(originalName || 'file');
    const safeOriginalName = path.basename(decodedName).replace(/\0/g, '');

    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(safeOriginalName);
    const basename = path.basename(safeOriginalName, ext) || 'file';
    return {
        storedName: `${uniqueSuffix}-${basename}${ext}`,
        originalName: safeOriginalName,
    };
}

function runRawParser(req, res, limit, cb) {
    const rawParser = express.raw({
        type: () => true,
        limit,
    });
    rawParser(req, res, cb);
}

// Upload raw image bytes (non-multipart) for better compatibility on some clients.
router.post('/upload/image/raw', authMiddleware, emailWritePermission, uploadLimiter, (req, res) => {
    runRawParser(req, res, MAX_IMAGE_UPLOAD_BYTES, (err) => {
        if (err) {
            console.error('[Upload] Raw image parse error:', err);
            if (err.type === 'entity.too.large' || err.status === 413) {
                return res.status(413).json({ error: uploadLimitError(MAX_IMAGE_UPLOAD_BYTES) });
            }
            return res.status(400).json({ error: '图片上传失败：请求体解析失败' });
        }

        const buf = req.body;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
            return res.status(400).json({ error: 'No file uploaded' });
        }
        if (buf.length > MAX_IMAGE_UPLOAD_BYTES) {
            return res.status(413).json({ error: uploadLimitError(MAX_IMAGE_UPLOAD_BYTES) });
        }

        let contentType = String(req.headers['content-type'] || '').toLowerCase();
        const allowedImages = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        const headerName = parseHeaderFilename(req.headers['x-file-name']);
        if (!allowedImages.includes(contentType)) {
            // Some clients may send `application/octet-stream` for raw uploads; infer by extension when possible.
            const inferred = headerName ? extensionToUploadMime(path.extname(headerName)) : '';
            if (inferred && allowedImages.includes(inferred)) {
                contentType = inferred;
            } else {
                return res.status(400).json({ error: '不支持的图片类型。仅支持：JPG/PNG/GIF/WebP' });
            }
        }

        const fallbackName = `image${mimeToUploadExtension(contentType) || ''}`;
        const originalName = headerName || fallbackName;
        const validation = validateUploadBuffer(buf, {
            filename: originalName,
            mimetype: contentType,
            kind: 'image',
        });
        if (!validation.ok) {
            return res.status(400).json({ error: validation.error });
        }
        const { storedName, originalName: safeOriginalName } = makeStoredFilename(originalName);

        const finalMime = canonicalUploadMime(validation.detected.mime, safeOriginalName);
        fs.promises.writeFile(path.join(UPLOADS_DIR, storedName), buf)
            .then(() => recordUploadedMedia({
                storedName,
                userId: req.user?.id ?? null,
                kind: 'image',
                buffer: buf,
                mimeType: finalMime,
                sizeBytes: buf.length,
            }))
            .then(() => {
                res.json({
                    success: true,
                    url: `/api/uploads/${storedName}`,
                    accessToken: buildUploadFileAccessToken(req, storedName),
                    filename: safeOriginalName,
                    size: buf.length,
                    mimetype: finalMime,
                });
            })
            .catch((e) => {
                console.error('[Upload] Raw image write error:', e);
                if (!res.headersSent) {
                    res.status(500).json({ error: '上传失败：写入文件失败' });
                }
            });
    });
});

// Upload raw attachment bytes (non-multipart) for better compatibility on some clients.
router.post('/upload/attachment/raw', authMiddleware, emailWritePermission, uploadLimiter, (req, res) => {
    runRawParser(req, res, MAX_ATTACHMENT_UPLOAD_BYTES, (err) => {
        if (err) {
            console.error('[Upload] Raw attachment parse error:', err);
            if (err.type === 'entity.too.large' || err.status === 413) {
                return res.status(413).json({ error: uploadLimitError(MAX_ATTACHMENT_UPLOAD_BYTES) });
            }
            return res.status(400).json({ error: '附件上传失败：请求体解析失败' });
        }

        const buf = req.body;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
            return res.status(400).json({ error: 'No file uploaded' });
        }
        if (buf.length > MAX_ATTACHMENT_UPLOAD_BYTES) {
            return res.status(413).json({ error: uploadLimitError(MAX_ATTACHMENT_UPLOAD_BYTES) });
        }

        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        const headerName = parseHeaderFilename(req.headers['x-file-name']);
        const fallbackName = `file${mimeToUploadExtension(contentType) || ''}`;
        const originalName = headerName || fallbackName;

        if (!isAllowedAttachmentMetadata(contentType, originalName)) {
            return res.status(400).json({ error: '不支持的文件类型。仅支持：图片、音频、MP4 视频、PDF、Word、Excel、文本文件' });
        }

        const validation = validateUploadBuffer(buf, {
            filename: originalName,
            mimetype: contentType,
            kind: 'attachment',
        });
        if (!validation.ok) {
            return res.status(400).json({ error: validation.error });
        }

        const { storedName, originalName: safeOriginalName } = makeStoredFilename(originalName);

        const finalMime = canonicalUploadMime(validation.detected.mime, safeOriginalName);
        fs.promises.writeFile(path.join(UPLOADS_DIR, storedName), buf)
            .then(() => recordUploadedMedia({
                storedName,
                userId: req.user?.id ?? null,
                kind: 'attachment',
                buffer: buf,
                mimeType: finalMime,
                sizeBytes: buf.length,
            }))
            .then(() => {
                res.json({
                    success: true,
                    files: [
                        {
                            url: `/api/uploads/${storedName}`,
                            accessToken: buildUploadFileAccessToken(req, storedName),
                            filename: safeOriginalName,
                            size: buf.length,
                            mimetype: finalMime,
                        },
                    ],
                });
            })
            .catch((e) => {
                console.error('[Upload] Raw attachment write error:', e);
                if (!res.headersSent) {
                    res.status(500).json({ error: '上传失败：写入文件失败' });
                }
            });
    });
});

// Upload single file (for images pasted in editor)
router.post('/upload/image', authMiddleware, emailWritePermission, uploadLimiter, (req, res) => {
    const uploadMiddleware = imageUpload.single('image');

    uploadMiddleware(req, res, (err) => {
        if (err) {
            console.error('[Upload] Multer error (image):', err);
            removeRequestUploads(req);

            if (err instanceof multer.MulterError) {
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(400).json({ error: uploadLimitError(MAX_IMAGE_UPLOAD_BYTES) });
                }
                if (err.code === 'LIMIT_UNEXPECTED_FILE') {
                    return res.status(400).json({ error: '意外的文件字段名' });
                }
                return res.status(400).json({ error: `上传错误: ${err.message}` });
            }

            if (err.message === 'File type not allowed') {
                return res.status(400).json({ error: '不支持的文件类型。仅支持：图片、音频、MP4 视频、PDF、Word、Excel、文本文件' });
            }

            return res.status(500).json({ error: '上传失败，请稍后重试' });
        }

        try {
            if (!req.file) {
                return res.status(400).json({ error: 'No file uploaded' });
            }

            const validation = validateStoredUpload(req.file, 'image');
            if (!validation.ok) {
                return res.status(400).json({ error: validation.error });
            }

            const fileUrl = `/api/uploads/${req.file.filename}`;
            const finalMime = canonicalUploadMime(validation.detected.mime, req.file.originalname);

            recordUploadedMedia({
                storedName: req.file.filename,
                userId: req.user?.id ?? null,
                kind: 'image',
                filePath: req.file.path,
                mimeType: finalMime,
                sizeBytes: req.file.size,
            }).then(() => {
                res.json({
                    success: true,
                    url: fileUrl,
                    accessToken: buildUploadFileAccessToken(req, req.file.filename),
                    filename: req.file.originalname,
                    size: req.file.size,
                });
            }).catch((recordErr) => {
                console.error('[Upload] Image provenance record error:', recordErr);
                removeRequestUploads(req);
                if (!res.headersSent) {
                    res.status(500).json({ error: 'Failed to upload image' });
                }
            });
        } catch (error) {
            console.error('[Upload] Image upload error:', error);
            removeRequestUploads(req);
            res.status(500).json({ error: 'Failed to upload image' });
        }
    });
});

// Upload multiple files (for attachments)
router.post('/upload/attachments', authMiddleware, emailWritePermission, uploadLimiter, (req, res) => {
    const uploadMiddleware = attachmentUpload.array('files', 10);

    uploadMiddleware(req, res, (err) => {
        if (err) {
            console.error('[Upload] Multer error:', err);
            removeRequestUploads(req);

            // Handle specific multer errors
            if (err instanceof multer.MulterError) {
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(400).json({ error: uploadLimitError(MAX_ATTACHMENT_UPLOAD_BYTES) });
                }
                if (err.code === 'LIMIT_FILE_COUNT') {
                    return res.status(400).json({ error: '文件数量超过限制 (最多10个)' });
                }
                if (err.code === 'LIMIT_UNEXPECTED_FILE') {
                    return res.status(400).json({ error: '意外的文件字段名' });
                }
                return res.status(400).json({ error: `上传错误: ${err.message}` });
            }

            // Handle file filter errors (unsupported file types)
            if (err.message === 'File type not allowed') {
                return res.status(400).json({ error: '不支持的文件类型。仅支持：图片、音频、MP4 视频、PDF、Word、Excel、文本文件' });
            }

            // Generic error
            return res.status(500).json({ error: '上传失败，请稍后重试' });
        }

        // No error, check if files were uploaded
        try {
            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files uploaded' });
            }

            const validations = req.files.map(file => validateStoredUpload(file, 'attachment'));
            if (validations.some(validation => !validation.ok)) {
                req.files.forEach(file => removeUploadedFile(file.path));
                return res.status(400).json({ error: '不支持的文件类型。仅支持：图片、音频、MP4 视频、PDF、Word、Excel、文本文件' });
            }

            const files = req.files.map((file, index) => ({
                url: `/api/uploads/${file.filename}`,
                accessToken: buildUploadFileAccessToken(req, file.filename),
                filename: file.originalname,
                size: file.size,
                mimetype: canonicalUploadMime(validations[index].detected.mime, file.originalname),
            }));

            Promise.all(req.files.map((file, index) => recordUploadedMedia({
                storedName: file.filename,
                userId: req.user?.id ?? null,
                kind: 'attachment',
                filePath: file.path,
                mimeType: files[index].mimetype,
                sizeBytes: file.size,
            }))).then(() => {
                console.log(`[Upload] Successfully uploaded ${files.length} file(s)`);
                res.json({
                    success: true,
                    files: files,
                });
            }).catch((recordErr) => {
                console.error('[Upload] Attachment provenance record error:', recordErr);
                removeRequestUploads(req);
                if (!res.headersSent) {
                    res.status(500).json({ error: 'Failed to process attachments' });
                }
            });
        } catch (error) {
            console.error('[Upload] Attachment processing error:', error);
            removeRequestUploads(req);
            res.status(500).json({ error: 'Failed to process attachments' });
        }
    });
});

/**
 * GET /api/download/:filename
 * Secure file download endpoint with authentication
 * Attachments require auth, avatars are public
 */
router.get('/download/:filename', (req, res) => {
    const filename = normalizeFilenameParam(req.params.filename);
    if (!filename) {
        return res.status(400).json({ error: '文件名无效' });
    }
    const filepath = path.join(UPLOADS_DIR, filename);

    // Avatar files are public (user profile pictures, strictly image-only with sandbox CSP)
    if (isPublicAvatarFilename(filename)) {
        if (!fs.existsSync(filepath)) {
            return res.status(404).json({ error: '文件不存在' });
        }
        setDownloadHeaders(res, filename, { inline: true, cachePublic: true, sandbox: true });
        return res.sendFile(filepath);
    }

    // All other files require a primary Authorization header or a matching scoped URL token.
    authenticateUploadFileAccess(req, res, filename, SCOPED_ACCESS_PURPOSES.DOWNLOAD_FILE, () => {
        if (!fs.existsSync(filepath)) {
            return res.status(404).json({ error: '文件不存在' });
        }
        // Get original filename from request or use stored name
        const originalName = req.query.name || filename;

        setDownloadHeaders(res, originalName);

        res.sendFile(filepath, (err) => {
            if (err) {
                console.error('[Download] Error sending file:', err);
                if (!res.headersSent) {
                    res.status(500).json({ error: '下载失败' });
                }
            }
        });
    });
});

/**
 * GET /api/uploads/avatars/:filename
 * Public avatar access (no auth required)
 */
router.get('/uploads/avatars/:filename', (req, res) => {
    const filename = normalizeFilenameParam(req.params.filename);
    if (!filename || !ALLOWED_AVATAR_EXT_PATTERN.test(filename)) {
        return res.status(404).json({ error: '头像不存在' });
    }
    const filepath = path.join(UPLOADS_DIR, 'avatars', filename);

    if (!fs.existsSync(filepath)) {
        return res.status(404).json({ error: '头像不存在' });
    }

    setDownloadHeaders(res, filename, { inline: true, cachePublic: true, sandbox: true });
    res.sendFile(filepath);
});

/**
 * GET /api/uploads/mail-inline/:refId
 * Authenticated, email-bound access to externalized inline raster images.
 * Uses primary-key lookup on EmailInlineImageRefs + lightweight Email/MailAccount
 * check (never reads Emails.htmlBody TOAST).
 */
async function handleMailInlineImageRequest(req, res) {
    const rawRefId = typeof req.params.refId === 'string' ? req.params.refId.trim().toLowerCase() : '';
    if (!UUID_V4_OR_ANY_RE.test(rawRefId)) {
        return res.status(400).json({ error: '无效的内嵌图片标识' });
    }

    const serveVerifiedInlineRef = async (scopedUser = null) => {
        try {
            const ref = await EmailInlineImageRef.findByPk(rawRefId, {
                attributes: ['refId', 'emailId', 'storageVersion', 'sha256', 'mimeType', 'ext', 'sizeBytes'],
            });
            if (!ref) {
                return res.status(404).json({ error: '图片不存在' });
            }

            if (scopedUser) {
                if (!scopedUser.resource || String(scopedUser.resource) !== String(ref.emailId)) {
                    return res.status(403).json({ error: '图片访问令牌与所属邮件不匹配' });
                }
            }

            const email = await Email.findByPk(ref.emailId, {
                attributes: ['id', 'accountId'],
                include: [{
                    model: MailAccount,
                    attributes: ['id'],
                    where: { removedAt: null },
                    required: true,
                }],
            });
            if (!email) {
                return res.status(404).json({ error: '图片所属邮件不存在或不可访问' });
            }

            let opened;
            try {
                opened = await openVerifiedObjectFd({
                    sha256: ref.sha256,
                    ext: ref.ext,
                    expectedSizeBytes: ref.sizeBytes,
                    verifyHash: true,
                    useDigestCache: true,
                });
            } catch (openErr) {
                if (openErr && openErr.code === 'ENOENT') {
                    return res.status(404).json({ error: '图片文件不存在' });
                }
                console.error('[Upload] Inline image object verification failed:', openErr.message);
                return res.status(500).json({ error: '图片文件校验失败' });
            }

            res.setHeader('Content-Type', ref.mimeType);
            res.setHeader('Content-Length', String(opened.sizeBytes));
            res.setHeader('Content-Disposition', 'inline');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
            res.setHeader('Cache-Control', 'private, no-store');

            let readStream;
            try {
                readStream = opened.fh.createReadStream({
                    autoClose: true,
                    start: 0,
                });
            } catch (streamCreateErr) {
                await opened.fh.close().catch(() => {});
                console.error('[Upload] Inline image stream init error:', streamCreateErr.message);
                if (!res.headersSent) {
                    return res.status(500).json({ error: '图片读取失败' });
                }
                return undefined;
            }

            const onClose = () => {
                if (!readStream.destroyed) {
                    readStream.destroy();
                }
            };
            res.once?.('close', onClose);

            return pipeline(readStream, res, (pipeErr) => {
                res.removeListener?.('close', onClose);
                if (pipeErr && pipeErr.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
                    console.error('[Upload] Inline image stream error:', pipeErr.message);
                    if (!res.headersSent) {
                        res.status(500).json({ error: '图片读取失败' });
                    }
                }
            });
        } catch (error) {
            console.error('[Upload] Inline image serve error:', error);
            if (!res.headersSent) {
                return res.status(500).json({ error: '图片加载失败' });
            }
            return undefined;
        }
    };

    const scopedToken = typeof req.query.access_token === 'string' ? req.query.access_token : null;
    if (scopedToken) {
        if (typeof req.query.token === 'string' && req.query.token) {
            return res.status(401).json({ error: 'URL 登录令牌已停止支持' });
        }

        try {
            const scopedUser = await authenticateScopedAccessToken(scopedToken, {
                purpose: SCOPED_ACCESS_PURPOSES.MAIL_INLINE_IMAGE,
            });

            req.user = scopedUser;
            if (!hasPermission(scopedUser, PERMISSIONS.EMAIL_VIEW)) {
                return sendPermissionDenied(res);
            }
            return serveVerifiedInlineRef(scopedUser);
        } catch (err) {
            const status = Number.isInteger(err?.status) ? err.status : 401;
            return res.status(status).json({ error: status === 403 ? '短期访问令牌无权访问该图片' : '短期访问令牌无效或已过期' });
        }
    }

    return authMiddleware(req, res, (err) => {
        if (err) {
            return res.status(401).json({ error: '未授权，请先登录' });
        }
        if (!hasPermission(req.user, PERMISSIONS.EMAIL_VIEW)) {
            return sendPermissionDenied(res);
        }
        return serveVerifiedInlineRef(null);
    });
}

router.get('/uploads/mail-inline/:refId', handleMailInlineImageRequest);

/**
 * GET /api/uploads/:filename
 * Secure file access - requires authentication for non-avatar files
 */
router.get('/uploads/:filename', (req, res) => {
    const filename = normalizeFilenameParam(req.params.filename);
    if (!filename) {
        return res.status(400).json({ error: '文件名无效' });
    }
    const filepath = path.join(UPLOADS_DIR, filename);

    // Avatar files are public
    if (isPublicAvatarFilename(filename)) {
        if (!fs.existsSync(filepath)) {
            return res.status(404).json({ error: '文件不存在' });
        }
        setDownloadHeaders(res, filename, { inline: true, cachePublic: true });
        return res.sendFile(filepath);
    }

    // All other files require authentication. Browser URL access uses resource-bound scoped tokens.
    authenticateUploadFileAccess(req, res, filename, SCOPED_ACCESS_PURPOSES.UPLOAD_FILE, () => {
        if (!fs.existsSync(filepath)) {
            return res.status(404).json({ error: '文件不存在' });
        }
        setDownloadHeaders(res, filename, { inline: shouldRenderInline(req, filename) });
        res.sendFile(filepath);
    });
});

router._internal = {
    authenticateUploadFileAccess,
    handleMailInlineImageRequest,
    removeRequestUploads,
};

module.exports = router;
