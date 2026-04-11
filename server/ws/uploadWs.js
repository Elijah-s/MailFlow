const { WebSocketServer } = require('ws');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const { JWT_SECRET } = require('../middleware/auth');

const UPLOADS_DIR = path.join(__dirname, '../uploads');
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB (keep consistent with multer/raw endpoints)

const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const ALLOWED_ATTACHMENT_MIMES = [
    ...ALLOWED_IMAGE_MIMES,
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain',
];

const ALLOWED_ATTACHMENT_EXTS = [
    '.jpg', '.jpeg', '.png', '.gif', '.webp',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt',
];

function ensureUploadsDir() {
    if (!fs.existsSync(UPLOADS_DIR)) {
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeBasename(filename) {
    const raw = typeof filename === 'string' && filename ? filename : 'file';
    return path.basename(raw).replace(/\0/g, '') || 'file';
}

function extToMime(ext) {
    const e = String(ext || '').toLowerCase();
    if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
    if (e === '.png') return 'image/png';
    if (e === '.gif') return 'image/gif';
    if (e === '.webp') return 'image/webp';
    if (e === '.pdf') return 'application/pdf';
    if (e === '.txt') return 'text/plain';
    if (e === '.doc') return 'application/msword';
    if (e === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (e === '.xls') return 'application/vnd.ms-excel';
    if (e === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    return '';
}

function mimeToExt(mime) {
    const m = String(mime || '').toLowerCase();
    if (m === 'image/jpeg') return '.jpg';
    if (m === 'image/png') return '.png';
    if (m === 'image/gif') return '.gif';
    if (m === 'image/webp') return '.webp';
    if (m === 'application/pdf') return '.pdf';
    if (m === 'text/plain') return '.txt';
    if (m === 'application/msword') return '.doc';
    if (m === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return '.docx';
    if (m === 'application/vnd.ms-excel') return '.xls';
    if (m === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return '.xlsx';
    return '';
}

function normalizeOriginalName(originalName, mime, kind) {
    const base = safeBasename(originalName || (kind === 'image' ? 'image' : 'file'));
    const ext = path.extname(base);
    if (ext) return base;
    const inferred = mimeToExt(mime);
    return inferred ? `${base}${inferred}` : base;
}

function makeStoredFilename(originalName) {
    const safeOriginalName = safeBasename(originalName);
    const ext = path.extname(safeOriginalName);
    const base = path.basename(safeOriginalName, ext) || 'file';
    const shortBase = base.slice(0, 120);
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    return {
        storedName: `${uniqueSuffix}-${shortBase}${ext}`,
        originalName: `${shortBase}${ext}`,
    };
}

function isAllowedImageMime(mime) {
    return ALLOWED_IMAGE_MIMES.includes(String(mime || '').toLowerCase());
}

function isAllowedAttachmentByMimeOrExt(mime, filename) {
    const m = String(mime || '').toLowerCase();
    if (ALLOWED_ATTACHMENT_MIMES.includes(m)) return true;
    const ext = path.extname(String(filename || '')).toLowerCase();
    return ALLOWED_ATTACHMENT_EXTS.includes(ext);
}

function getRemoteIp(req) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return xff || String(req.headers['x-real-ip'] || '') || req.socket?.remoteAddress || '';
}

function toUtf8String(data) {
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
    return '';
}

function toBuffer(data) {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (Array.isArray(data)) return Buffer.concat(data);
    if (typeof data === 'string') return Buffer.from(data, 'utf8');
    return Buffer.from([]);
}

function tryParseJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function sendJson(ws, payload) {
    if (ws.readyState !== ws.OPEN) return;
    try {
        ws.send(JSON.stringify(payload));
    } catch {
        // ignore
    }
}

function rejectUpgrade(socket, status, message) {
    const reason = message ? ` ${message}` : '';
    socket.write(`HTTP/1.1 ${status}${reason}\r\n\r\n`);
    socket.destroy();
}

function attachUploadWebsocket(server) {
    ensureUploadsDir();

    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_UPLOAD_BYTES + 1024 * 1024,
        perMessageDeflate: false,
    });

    server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url || '', 'http://localhost');
        if (url.pathname !== '/api/ws/upload') {
            socket.destroy();
            return;
        }

        const token = url.searchParams.get('token');
        if (!token) {
            rejectUpgrade(socket, 401, 'Unauthorized');
            return;
        }

        let user;
        try {
            user = jwt.verify(token, JWT_SECRET);
        } catch {
            rejectUpgrade(socket, 401, 'Unauthorized');
            return;
        }

        req.user = user;
        wss.handleUpgrade(req, socket, head, (ws) => {
            ws.user = user;
            wss.emit('connection', ws, req);
        });
    });

    wss.on('connection', (ws, req) => {
        const remoteIp = getRemoteIp(req);
        const userId = ws.user?.id ?? 'unknown';
        const userAgent = String(req.headers['user-agent'] || '');

        let ctx = null;
        let isFinalizing = false;
        let keepAliveId = null;
        let lastProgressSentAt = 0;

        const cleanup = async () => {
            if (keepAliveId) {
                clearInterval(keepAliveId);
                keepAliveId = null;
            }

            if (ctx?.stream) {
                try { ctx.stream.destroy(); } catch { /* ignore */ }
            }

            if (ctx?.tmpPath && ctx?.finalPath && !ctx?.completed) {
                try {
                    if (fs.existsSync(ctx.tmpPath)) fs.unlinkSync(ctx.tmpPath);
                } catch {
                    // ignore
                }
            }
        };

        console.log(`[UploadWS] connect user=${userId} ip=${remoteIp} ua="${userAgent}"`);

        keepAliveId = setInterval(() => {
            if (ws.readyState !== ws.OPEN) return;
            try {
                ws.ping();
            } catch {
                // ignore
            }
        }, 15000);

        ws.on('close', () => {
            if (ctx) {
                console.log(`[UploadWS] close user=${userId} ip=${remoteIp} kind=${ctx.kind} id=${ctx.uploadId} received=${ctx.received}/${ctx.expected} completed=${ctx.completed}`);
            } else {
                console.log(`[UploadWS] close user=${userId} ip=${remoteIp} (no ctx)`);
            }
            cleanup().catch(() => {});
        });

        ws.on('error', (err) => {
            console.error('[UploadWS] socket error:', err?.message || err);
            cleanup().catch(() => {});
        });

        const fail = async (uploadId, message, code = 1008) => {
            sendJson(ws, { type: 'error', uploadId: uploadId || null, error: String(message || '上传失败') });
            await sleep(10);
            try { ws.close(code); } catch { /* ignore */ }
        };

        ws.on('message', async (data, isBinary) => {
            if (!ctx) {
                if (isBinary) {
                    await fail(null, '协议错误：缺少 start 消息');
                    return;
                }

                const msg = tryParseJson(toUtf8String(data));
                if (!msg || msg.type !== 'start') {
                    await fail(null, '协议错误：start 消息无效');
                    return;
                }

                const uploadId = typeof msg.uploadId === 'string' ? msg.uploadId.slice(0, 128) : '';
                const kind = msg.kind === 'image' || msg.kind === 'attachment' ? msg.kind : '';
                const size = Number(msg.size || 0);
                const rawMime = typeof msg.mime === 'string' ? msg.mime : '';
                const normalizedName = normalizeOriginalName(msg.filename, rawMime, kind);

                if (!uploadId) {
                    await fail(null, '缺少 uploadId');
                    return;
                }
                if (!kind) {
                    await fail(uploadId, '缺少 kind（image/attachment）');
                    return;
                }
                if (!Number.isFinite(size) || size <= 0) {
                    await fail(uploadId, '文件大小无效');
                    return;
                }
                if (size > MAX_UPLOAD_BYTES) {
                    await fail(uploadId, '文件大小超过限制 (最大10MB)');
                    return;
                }

                let mime = String(rawMime || '').toLowerCase();
                const ext = path.extname(normalizedName).toLowerCase();
                const inferredMime = extToMime(ext);

                if (kind === 'image') {
                    if (!isAllowedImageMime(mime)) {
                        if (inferredMime && isAllowedImageMime(inferredMime)) {
                            mime = inferredMime;
                        } else {
                            await fail(uploadId, '不支持的图片类型。仅支持：JPG/PNG/GIF/WebP');
                            return;
                        }
                    }
                } else {
                    if (!isAllowedAttachmentByMimeOrExt(mime, normalizedName)) {
                        await fail(uploadId, '不支持的文件类型。仅支持：图片、PDF、Word、Excel、文本文件');
                        return;
                    }
                    if (!mime && inferredMime) {
                        mime = inferredMime;
                    }
                }

                const { storedName, originalName } = makeStoredFilename(normalizedName);
                const tmpPath = path.join(UPLOADS_DIR, `${storedName}.part`);
                const finalPath = path.join(UPLOADS_DIR, storedName);

                try {
                    const stream = fs.createWriteStream(tmpPath, { flags: 'wx' });
                    ctx = {
                        uploadId,
                        kind,
                        mime: mime || 'application/octet-stream',
                        originalName,
                        storedName,
                        tmpPath,
                        finalPath,
                        expected: size,
                        received: 0,
                        completed: false,
                        stream,
                        startedAt: Date.now(),
                    };

                    stream.on('error', (err) => {
                        console.error('[UploadWS] write stream error:', err?.message || err);
                        fail(uploadId, '上传失败：写入文件失败').catch(() => {});
                    });
                } catch (err) {
                    console.error('[UploadWS] create write stream error:', err?.message || err);
                    await fail(uploadId, '上传失败：写入文件失败');
                    return;
                }

                console.log(`[UploadWS] start user=${userId} ip=${remoteIp} kind=${kind} id=${uploadId} name="${normalizedName}" size=${size}`);
                sendJson(ws, { type: 'ready', uploadId });
                return;
            }

            if (ctx.completed || isFinalizing) {
                return;
            }

            if (!isBinary) {
                const msg = tryParseJson(toUtf8String(data));
                if (msg?.type === 'cancel') {
                    await fail(ctx.uploadId, '已取消', 1000);
                    return;
                }
                await fail(ctx.uploadId, '协议错误：上传分片必须为二进制');
                return;
            }

            const buf = toBuffer(data);
            if (!buf.length) return;

            const nextReceived = ctx.received + buf.length;
            if (nextReceived > ctx.expected) {
                await fail(ctx.uploadId, '协议错误：收到的字节数超过声明大小');
                return;
            }

            try {
                if (ctx.received === 0) {
                    console.log(`[UploadWS] first-chunk user=${userId} ip=${remoteIp} kind=${ctx.kind} id=${ctx.uploadId} bytes=${buf.length}`);
                }
                ctx.stream.write(buf);
            } catch (err) {
                console.error('[UploadWS] write error:', err?.message || err);
                await fail(ctx.uploadId, '上传失败：写入文件失败');
                return;
            }

            ctx.received = nextReceived;

            const now = Date.now();
            if (now - lastProgressSentAt >= 500) {
                lastProgressSentAt = now;
                sendJson(ws, { type: 'progress', uploadId: ctx.uploadId, received: ctx.received, total: ctx.expected });
            }

            if (ctx.received < ctx.expected) return;

            isFinalizing = true;
            ctx.completed = true;

            try {
                await new Promise((resolve, reject) => {
                    ctx.stream.end((err) => (err ? reject(err) : resolve()));
                });
                fs.renameSync(ctx.tmpPath, ctx.finalPath);
            } catch (err) {
                console.error('[UploadWS] finalize error:', err?.message || err);
                await fail(ctx.uploadId, '上传失败：保存文件失败');
                return;
            }

            const url = `/api/uploads/${ctx.storedName}`;
            const file = {
                url,
                filename: ctx.originalName,
                size: ctx.expected,
                mimetype: ctx.mime,
            };

            const ms = Date.now() - ctx.startedAt;
            console.log(`[UploadWS] complete user=${userId} ip=${remoteIp} kind=${ctx.kind} id=${ctx.uploadId} bytes=${ctx.expected} ms=${ms}`);

            sendJson(ws, {
                type: 'complete',
                uploadId: ctx.uploadId,
                kind: ctx.kind,
                file,
                url: file.url,
                files: [file],
            });

            await sleep(10);
            try { ws.close(1000); } catch { /* ignore */ }
        });
    });
}

module.exports = { attachUploadWebsocket };
