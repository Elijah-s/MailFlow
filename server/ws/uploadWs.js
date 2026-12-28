const { WebSocketServer } = require('ws');
const path = require('path');
const fs = require('fs');
const {
    SCOPED_ACCESS_PURPOSES,
    authenticateScopedAccessToken,
    issueScopedAccessToken,
} = require('../services/scopedAccessTokens');
const { hasPermission, PERMISSIONS } = require('../middleware/permissions');
const {
    IMAGE_MIMES,
    canonicalUploadMime,
    extensionToUploadMime,
    isAllowedAttachmentMetadata,
    mimeToUploadExtension,
    validateUploadFile,
} = require('../utils/uploadContentValidation');
const { getClientIp } = require('../utils/requestIp');
const { recordUploadedMedia } = require('../services/uploadedMediaProvenanceService');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENT_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_CONCURRENT_WS_TOTAL = 50;
const MAX_CONCURRENT_WS_PER_USER = 5;
const WS_IDLE_TIMEOUT_MS = 60 * 1000;
const WS_MAX_LIFETIME_MS = 10 * 60 * 1000;

function isAllowedWsOrigin(req) {
    const origin = req.headers?.origin;
    if (!origin || process.env.NODE_ENV !== 'production') return true;
    const normalizedOrigin = String(origin).trim().replace(/\/+$/, '');
    const allowedOrigins = process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean)
        : [];
    if (allowedOrigins.includes(normalizedOrigin)) return true;
    const host = req.headers?.host;
    if (host) {
        try {
            const parsed = new URL(origin);
            if (parsed.host === host) return true;
        } catch {
            return false;
        }
    }
    return false;
}

function maxUploadBytes(kind) {
    return kind === 'image' ? MAX_IMAGE_UPLOAD_BYTES : MAX_ATTACHMENT_UPLOAD_BYTES;
}

function uploadLimitError(maxBytes) {
    return `文件大小超过限制 (最大${maxBytes / (1024 * 1024)}MB)`;
}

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

function normalizeOriginalName(originalName, mime, kind) {
    const base = safeBasename(originalName || (kind === 'image' ? 'image' : 'file'));
    const ext = path.extname(base);
    if (ext) return base;
    const inferred = mimeToUploadExtension(mime);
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
    return IMAGE_MIMES.includes(String(mime || '').toLowerCase());
}

function getRemoteIp(req) {
    return getClientIp(req);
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
        maxPayload: Math.max(MAX_IMAGE_UPLOAD_BYTES, MAX_ATTACHMENT_UPLOAD_BYTES) + 1024 * 1024,
        perMessageDeflate: false,
    });
    const activeByUser = new Map();
    let activeTotal = 0;

    server.on('upgrade', async (req, socket, head) => {
        try {
            const url = new URL(req.url || '', 'http://localhost');
            if (url.pathname !== '/api/ws/upload') {
                socket.destroy();
                return;
            }

            if (!isAllowedWsOrigin(req)) {
                rejectUpgrade(socket, 403, 'Forbidden');
                return;
            }

            if (activeTotal >= MAX_CONCURRENT_WS_TOTAL) {
                rejectUpgrade(socket, 503, 'Too Many Connections');
                return;
            }

            const token = url.searchParams.get('access_token');
            if (!token) {
                rejectUpgrade(socket, 401, 'Unauthorized');
                return;
            }

            let user;
            try {
                user = await authenticateScopedAccessToken(token, { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS });
            } catch {
                rejectUpgrade(socket, 401, 'Unauthorized');
                return;
            }

            if (!hasPermission(user, PERMISSIONS.EMAIL_WRITE)) {
                rejectUpgrade(socket, 403, 'Forbidden');
                return;
            }

            const uidKey = String(user.id);
            if ((activeByUser.get(uidKey) || 0) >= MAX_CONCURRENT_WS_PER_USER) {
                rejectUpgrade(socket, 429, 'Too Many Concurrent Uploads');
                return;
            }

            const shared=require('../services/sharedState');
            if (shared.split()) {
                const key='ws:'+shared.hash(uidKey);
                const token=require('node:crypto').randomUUID();
                const update=add=>shared.locked(key,async tx=>{
                    const slots=await shared.get(key,tx)||{};
                    for(const k of Object.keys(slots)) if (slots[k]<Date.now() || k===token) delete slots[k];
                    if (add && Object.keys(slots).length>=MAX_CONCURRENT_WS_PER_USER) return false;
                    if (add) slots[token]=Date.now()+WS_MAX_LIFETIME_MS;
                    await shared.put(key,slots,WS_MAX_LIFETIME_MS,tx);
                    return true;
                });
                if (!await update(true)) return rejectUpgrade(socket,429,'Too Many Concurrent Uploads');
                socket.once('close',()=>update(false).catch(()=>{}));
            }
            req.user = user;
            wss.handleUpgrade(req, socket, head, (ws) => {
                ws.user = user;
                wss.emit('connection', ws, req);
            });
        } catch (err) {
            console.error('[UploadWS] upgrade error:', err?.message || err);
            try { socket.destroy(); } catch { /* ignore */ }
        }
    });

    wss.on('connection', (ws, req) => {
        const remoteIp = getRemoteIp(req);
        const userId = ws.user?.id ?? 'unknown';
        const uidKey = String(userId);
        activeTotal += 1;
        activeByUser.set(uidKey, (activeByUser.get(uidKey) || 0) + 1);
        let slotReleased = false;
        let ctx = null;
        let isFinalizing = false;
        let keepAliveId = null;
        let lifetimeTimerId = null;
        let lastActivityAt = Date.now();
        let lastProgressSentAt = 0;

        const cleanup = async () => {
            if (!slotReleased) {
                slotReleased = true;
                activeTotal = Math.max(0, activeTotal - 1);
                const nextCount = (activeByUser.get(uidKey) || 1) - 1;
                if (nextCount <= 0) activeByUser.delete(uidKey);
                else activeByUser.set(uidKey, nextCount);
            }
            if (keepAliveId) {
                clearInterval(keepAliveId);
                keepAliveId = null;
            }
            if (lifetimeTimerId) {
                clearTimeout(lifetimeTimerId);
                lifetimeTimerId = null;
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

        console.log(`[UploadWS] connect user=${userId} ip=${remoteIp}`);

        ws.on('pong', () => {
            lastActivityAt = Date.now();
        });

        keepAliveId = setInterval(() => {
            if (ws.readyState !== ws.OPEN) return;
            if (Date.now() - lastActivityAt > WS_IDLE_TIMEOUT_MS) {
                try { ws.terminate(); } catch { /* ignore */ }
                return;
            }
            try {
                ws.ping();
            } catch {
                // ignore
            }
        }, 15000);
        keepAliveId.unref?.();

        lifetimeTimerId = setTimeout(() => {
            if (ws.readyState === ws.OPEN) {
                try { ws.close(1008, 'Upload timeout'); } catch { /* ignore */ }
            }
        }, WS_MAX_LIFETIME_MS);
        lifetimeTimerId.unref?.();

        ws.on('close', () => {
            if (ctx) {
                console.log(`[UploadWS] close user=${userId} ip=${remoteIp} kind=${ctx.kind} received=${ctx.received}/${ctx.expected} completed=${ctx.completed}`);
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
            lastActivityAt = Date.now();
            try {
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
                const maxBytes = maxUploadBytes(kind);
                if (size > maxBytes) {
                    await fail(uploadId, uploadLimitError(maxBytes));
                    return;
                }

                let mime = String(rawMime || '').toLowerCase();
                const ext = path.extname(normalizedName).toLowerCase();
                const inferredMime = extensionToUploadMime(ext);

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
                    if (!isAllowedAttachmentMetadata(mime, normalizedName)) {
                        await fail(uploadId, '不支持的文件类型。仅支持：图片、音频、MP4 视频、PDF、Word、Excel、文本文件');
                        return;
                    }
                    if ((!mime || mime === 'application/octet-stream') && inferredMime) {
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

                console.log(`[UploadWS] start user=${userId} ip=${remoteIp} kind=${kind} size=${size}`);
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
                    console.log(`[UploadWS] first-chunk user=${userId} ip=${remoteIp} kind=${ctx.kind} bytes=${buf.length}`);
                }
                const okToContinue = ctx.stream.write(buf);
                if (!okToContinue && ws._socket && !ws._socket.destroyed) {
                    ws._socket.pause();
                    ctx.stream.once('drain', () => {
                        if (ws._socket && !ws._socket.destroyed) {
                            ws._socket.resume();
                        }
                    });
                }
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
            try {
                await new Promise((resolve, reject) => {
                    ctx.stream.end((err) => (err ? reject(err) : resolve()));
                });
                const validation = validateUploadFile(ctx.tmpPath, {
                    filename: ctx.originalName,
                    mimetype: ctx.mime,
                    kind: ctx.kind,
                });
                if (!validation.ok) {
                    try { fs.unlinkSync(ctx.tmpPath); } catch { /* ignore */ }
                    await fail(ctx.uploadId, validation.error || '不支持的文件类型');
                    return;
                }
                ctx.mime = canonicalUploadMime(validation.detected.mime, ctx.originalName);
                fs.renameSync(ctx.tmpPath, ctx.finalPath);
                await recordUploadedMedia({
                    storedName: ctx.storedName,
                    userId: ws.user?.id ?? null,
                    kind: ctx.kind,
                    filePath: ctx.finalPath,
                    mimeType: ctx.mime,
                    sizeBytes: ctx.expected,
                });
                ctx.completed = true;
            } catch (err) {
                console.error('[UploadWS] finalize error:', err?.message || err);
                await fail(ctx.uploadId, '上传失败：保存文件失败');
                return;
            }

            const url = `/api/uploads/${ctx.storedName}`;
            const accessToken = issueScopedAccessToken(ws.user, {
                purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
                resource: ctx.storedName,
            });
            const file = {
                url,
                accessToken,
                filename: ctx.originalName,
                size: ctx.expected,
                mimetype: ctx.mime,
            };

            const ms = Date.now() - ctx.startedAt;
            console.log(`[UploadWS] complete user=${userId} ip=${remoteIp} kind=${ctx.kind} bytes=${ctx.expected} ms=${ms}`);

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
            } catch (err) {
                console.error('[UploadWS] message error:', err?.message || err);
                await fail(ctx?.uploadId || null, '上传失败');
            }
        });
    });
}

module.exports = { attachUploadWebsocket };
