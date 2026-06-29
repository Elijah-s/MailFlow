const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');
const router = express.Router();

const emailWritePermission = requirePermission(PERMISSIONS.EMAIL_WRITE);

function applyAuthFromQueryToken(req) {
    if (req.headers.authorization) return;
    const token = typeof req.query.token === 'string' ? req.query.token : null;
    if (!token) return;
    req.headers.authorization = `Bearer ${token}`;
}

// Ensure uploads directory exists
const UPLOADS_DIR = path.join(__dirname, '../uploads');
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

const upload = multer({
    storage: storage,
    limits: {
        fileSize: 10 * 1024 * 1024, // 10MB limit
    },
    fileFilter: (req, file, cb) => {
        // Allow images and common document types
        const allowedMimes = [
            'image/jpeg',
            'image/png',
            'image/gif',
            'image/webp',
            'application/pdf',
            'application/msword',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'application/vnd.ms-excel',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'text/plain',
        ];

        if (allowedMimes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('File type not allowed'));
        }
    }
});

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB limit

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

function mimeToExt(mime) {
    const m = String(mime || '').toLowerCase();
    if (m === 'image/jpeg') return '.jpg';
    if (m === 'image/png') return '.png';
    if (m === 'image/gif') return '.gif';
    if (m === 'image/webp') return '.webp';
    if (m === 'application/pdf') return '.pdf';
    if (m === 'text/plain') return '.txt';
    return '';
}

function extToMime(ext) {
    const e = String(ext || '').toLowerCase();
    if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
    if (e === '.png') return 'image/png';
    if (e === '.gif') return 'image/gif';
    if (e === '.webp') return 'image/webp';
    return '';
}

function isAllowedAttachmentMime(mime) {
    const m = String(mime || '').toLowerCase();
    return [
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'text/plain',
    ].includes(m);
}

function isAllowedAttachmentExtension(filename) {
    const ext = path.extname(String(filename || '')).toLowerCase();
    return ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt'].includes(ext);
}

function runRawParser(req, res, cb) {
    const rawParser = express.raw({
        type: () => true,
        limit: MAX_UPLOAD_BYTES,
    });
    rawParser(req, res, cb);
}

// Upload raw image bytes (non-multipart) for better compatibility on some clients.
router.post('/upload/image/raw', authMiddleware, emailWritePermission, (req, res) => {
    runRawParser(req, res, (err) => {
        if (err) {
            console.error('[Upload] Raw image parse error:', err);
            if (err.type === 'entity.too.large' || err.status === 413) {
                return res.status(413).json({ error: '文件大小超过限制 (最大10MB)' });
            }
            return res.status(400).json({ error: '图片上传失败：请求体解析失败' });
        }

        const buf = req.body;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
            return res.status(400).json({ error: 'No file uploaded' });
        }
        if (buf.length > MAX_UPLOAD_BYTES) {
            return res.status(413).json({ error: '文件大小超过限制 (最大10MB)' });
        }

        let contentType = String(req.headers['content-type'] || '').toLowerCase();
        const allowedImages = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        const headerName = parseHeaderFilename(req.headers['x-file-name']);
        if (!allowedImages.includes(contentType)) {
            // Some clients may send `application/octet-stream` for raw uploads; infer by extension when possible.
            const inferred = headerName ? extToMime(path.extname(headerName)) : '';
            if (inferred && allowedImages.includes(inferred)) {
                contentType = inferred;
            } else {
                return res.status(400).json({ error: '不支持的图片类型。仅支持：JPG/PNG/GIF/WebP' });
            }
        }

        const fallbackName = `image${mimeToExt(contentType) || ''}`;
        const originalName = headerName || fallbackName;
        const { storedName, originalName: safeOriginalName } = makeStoredFilename(originalName);

        try {
            fs.writeFileSync(path.join(UPLOADS_DIR, storedName), buf);
        } catch (e) {
            console.error('[Upload] Raw image write error:', e);
            return res.status(500).json({ error: '上传失败：写入文件失败' });
        }

        return res.json({
            success: true,
            url: `/api/uploads/${storedName}`,
            filename: safeOriginalName,
            size: buf.length,
            mimetype: contentType,
        });
    });
});

// Upload raw attachment bytes (non-multipart) for better compatibility on some clients.
router.post('/upload/attachment/raw', authMiddleware, emailWritePermission, (req, res) => {
    runRawParser(req, res, (err) => {
        if (err) {
            console.error('[Upload] Raw attachment parse error:', err);
            if (err.type === 'entity.too.large' || err.status === 413) {
                return res.status(413).json({ error: '文件大小超过限制 (最大10MB)' });
            }
            return res.status(400).json({ error: '附件上传失败：请求体解析失败' });
        }

        const buf = req.body;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
            return res.status(400).json({ error: 'No file uploaded' });
        }
        if (buf.length > MAX_UPLOAD_BYTES) {
            return res.status(413).json({ error: '文件大小超过限制 (最大10MB)' });
        }

        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        const headerName = parseHeaderFilename(req.headers['x-file-name']);
        const fallbackName = `file${mimeToExt(contentType) || ''}` || 'file';
        const originalName = headerName || fallbackName;

        const allowedByMime = isAllowedAttachmentMime(contentType);
        const allowedByExt = isAllowedAttachmentExtension(originalName);
        if (!allowedByMime && !allowedByExt) {
            return res.status(400).json({ error: '不支持的文件类型。仅支持：图片、PDF、Word、Excel、文本文件' });
        }

        const { storedName, originalName: safeOriginalName } = makeStoredFilename(originalName);

        try {
            fs.writeFileSync(path.join(UPLOADS_DIR, storedName), buf);
        } catch (e) {
            console.error('[Upload] Raw attachment write error:', e);
            return res.status(500).json({ error: '上传失败：写入文件失败' });
        }

        return res.json({
            success: true,
            files: [
                {
                    url: `/api/uploads/${storedName}`,
                    filename: safeOriginalName,
                    size: buf.length,
                    mimetype: contentType || 'application/octet-stream',
                },
            ],
        });
    });
});

// Upload single file (for images pasted in editor)
router.post('/upload/image', authMiddleware, emailWritePermission, (req, res) => {
    const uploadMiddleware = upload.single('image');

    uploadMiddleware(req, res, (err) => {
        if (err) {
            console.error('[Upload] Multer error (image):', err);

            if (err instanceof multer.MulterError) {
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(400).json({ error: '文件大小超过限制 (最大10MB)' });
                }
                if (err.code === 'LIMIT_UNEXPECTED_FILE') {
                    return res.status(400).json({ error: '意外的文件字段名' });
                }
                return res.status(400).json({ error: `上传错误: ${err.message}` });
            }

            if (err.message === 'File type not allowed') {
                return res.status(400).json({ error: '不支持的文件类型。仅支持：图片、PDF、Word、Excel、文本文件' });
            }

            return res.status(500).json({ error: `上传失败: ${err.message}` });
        }

        try {
            if (!req.file) {
                return res.status(400).json({ error: 'No file uploaded' });
            }

            const fileUrl = `/api/uploads/${req.file.filename}`;

            res.json({
                success: true,
                url: fileUrl,
                filename: req.file.originalname,
                size: req.file.size,
            });
        } catch (error) {
            console.error('[Upload] Image upload error:', error);
            res.status(500).json({ error: 'Failed to upload image' });
        }
    });
});

// Upload multiple files (for attachments)
router.post('/upload/attachments', authMiddleware, emailWritePermission, (req, res) => {
    const uploadMiddleware = upload.array('files', 10);

    uploadMiddleware(req, res, (err) => {
        if (err) {
            console.error('[Upload] Multer error:', err);

            // Handle specific multer errors
            if (err instanceof multer.MulterError) {
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(400).json({ error: '文件大小超过限制 (最大10MB)' });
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
                return res.status(400).json({ error: '不支持的文件类型。仅支持：图片、PDF、Word、Excel、文本文件' });
            }

            // Generic error
            return res.status(500).json({ error: `上传失败: ${err.message}` });
        }

        // No error, check if files were uploaded
        try {
            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files uploaded' });
            }

            const files = req.files.map(file => ({
                url: `/api/uploads/${file.filename}`,
                filename: file.originalname,
                size: file.size,
                mimetype: file.mimetype,
            }));

            console.log(`[Upload] Successfully uploaded ${files.length} file(s)`);
            res.json({
                success: true,
                files: files,
            });
        } catch (error) {
            console.error('[Upload] Attachment processing error:', error);
            res.status(500).json({ error: 'Failed to process attachments' });
        }
    });
});

/**
 * GET /api/download/:filename
 * Secure file download endpoint with authentication
 * Attachments require auth, avatars are public
 */
router.get('/download/:filename', (req, res, next) => {
    const filename = req.params.filename;
    const filepath = path.join(UPLOADS_DIR, path.basename(filename));

    // Check if file exists
    if (!fs.existsSync(filepath)) {
        return res.status(404).json({ error: '文件不存在' });
    }

    // Avatars directory is public (user profile pictures) - served statically
    // But if someone requests an avatar via /download, allow it
    if (filename.startsWith('avatar_') || req.path.includes('/avatars/')) {
        return res.sendFile(filepath);
    }

    // All other files require authentication
    applyAuthFromQueryToken(req);
    authMiddleware(req, res, (err) => {
        if (err) {
            return res.status(401).json({ error: '未授权，请先登录' });
        }

        // Get original filename from request or use stored name
        const originalName = req.query.name || filename;

        // Set proper headers for download
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(originalName)}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');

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
    const filename = req.params.filename;
    const filepath = path.join(UPLOADS_DIR, 'avatars', path.basename(filename));

    if (!fs.existsSync(filepath)) {
        return res.status(404).json({ error: '头像不存在' });
    }

    res.sendFile(filepath);
});

/**
 * GET /api/uploads/:filename
 * Secure file access - requires authentication for non-avatar files
 */
router.get('/uploads/:filename', (req, res, next) => {
    const filename = req.params.filename;
    const filepath = path.join(UPLOADS_DIR, path.basename(filename));

    if (!fs.existsSync(filepath)) {
        return res.status(404).json({ error: '文件不存在' });
    }

    // Avatar files are public
    if (filename.startsWith('avatar_')) {
        return res.sendFile(filepath);
    }

    // All other files require authentication
    applyAuthFromQueryToken(req);
    authMiddleware(req, res, (err) => {
        if (err) {
            return res.status(401).json({ error: '未授权，请先登录' });
        }
        res.sendFile(filepath);
    });
});

module.exports = router;
