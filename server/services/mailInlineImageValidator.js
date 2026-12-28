'use strict';

const crypto = require('crypto');
const sharp = require('sharp');

const ALLOWED_RASTER_MIME_TO_EXT = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
});

const CANONICAL_MIME_BY_EXT = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
});

const SHARP_FORMAT_TO_EXT = Object.freeze({
    png: 'png',
    jpeg: 'jpg',
    gif: 'gif',
    webp: 'webp',
});

const MAX_SINGLE_BASE64_BYTES = 14 * 1024 * 1024;
const MAX_SINGLE_DECODED_BYTES = 10 * 1024 * 1024;
const MAX_HTML_BYTES = 50 * 1024 * 1024;
const MAX_EMAIL_TOTAL_DECODED_BYTES = 40 * 1024 * 1024;
const MAX_EMAIL_INLINE_IMAGES = 100;

const MAX_IMAGE_WIDTH = 12000;
const MAX_IMAGE_HEIGHT = 12000;
const MAX_IMAGE_PIXELS = 25_000_000;
const MAX_IMAGE_FRAMES = 120;
const MAX_IMAGE_CUMULATIVE_PIXELS = 60_000_000;

const MAX_CONCURRENT_IMAGE_DECODES = 2;
const MAX_DECODE_QUEUE_LENGTH = 32;
const IMAGE_DECODE_TIMEOUT_MS = 8000;
const MAX_OUTBOUND_MIME_BYTES = 30 * 1024 * 1024;

let activeDecodeSlots = 0;
const decodeWaitQueue = [];

function acquireDecodeSlot(maxQueueLength = MAX_DECODE_QUEUE_LENGTH) {
    if (activeDecodeSlots < MAX_CONCURRENT_IMAGE_DECODES) {
        activeDecodeSlots += 1;
        return Promise.resolve();
    }
    if (decodeWaitQueue.length >= maxQueueLength) {
        const err = new Error('Image decode wait queue is full');
        err.code = 'IMAGE_DECODE_QUEUE_FULL';
        return Promise.reject(err);
    }
    return new Promise((resolve) => {
        decodeWaitQueue.push(resolve);
    });
}

function releaseDecodeSlot() {
    activeDecodeSlots = Math.max(0, activeDecodeSlots - 1);
    if (decodeWaitQueue.length > 0 && activeDecodeSlots < MAX_CONCURRENT_IMAGE_DECODES) {
        activeDecodeSlots += 1;
        const next = decodeWaitQueue.shift();
        if (next) next();
    }
}

/**
 * Execute an underlying decode task with bounded concurrency AND bounded wait queue.
 * CRITICAL: If `timeoutMs` fires before the underlying task finishes, the caller
 * receives `IMAGE_DECODE_TIMEOUT` promptly, while the semaphore slot remains held
 * until the underlying task ACTUALLY settles — guaranteeing true concurrency can
 * NEVER exceed `MAX_CONCURRENT_IMAGE_DECODES`.
 */
async function withDecodeSlot(fn, options = {}) {
    const maxQueueLength = Number.isInteger(options.maxQueueLength) && options.maxQueueLength >= 0
        ? options.maxQueueLength
        : MAX_DECODE_QUEUE_LENGTH;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : null;

    await acquireDecodeSlot(maxQueueLength);

    let taskPromise;
    try {
        taskPromise = Promise.resolve().then(() => fn());
    } catch (syncError) {
        releaseDecodeSlot();
        throw syncError;
    }

    // Slot ownership strictly follows the real lifetime of taskPromise
    const releaseOnce = () => {
        releaseDecodeSlot();
    };
    taskPromise.then(releaseOnce, releaseOnce);

    if (!timeoutMs) {
        return taskPromise;
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                const err = new Error(`Image validation timed out after ${timeoutMs}ms`);
                err.code = 'IMAGE_DECODE_TIMEOUT';
                reject(err);
            }
        }, timeoutMs);

        taskPromise.then(
            (result) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(result);
                }
            },
            (error) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(error);
                }
            }
        );
    });
}

function normalizeRasterMime(rawMime) {
    const cleaned = String(rawMime || '').trim().toLowerCase();
    if (!cleaned) return null;
    const ext = ALLOWED_RASTER_MIME_TO_EXT[cleaned];
    if (!ext) return null;
    return CANONICAL_MIME_BY_EXT[ext];
}

function detectImageMagic(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
        return null;
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buffer[0] === 0x89
        && buffer[1] === 0x50
        && buffer[2] === 0x4E
        && buffer[3] === 0x47
        && buffer[4] === 0x0D
        && buffer[5] === 0x0A
        && buffer[6] === 0x1A
        && buffer[7] === 0x0A
    ) {
        return { mimeType: 'image/png', ext: 'png' };
    }

    // JPEG: FF D8 FF
    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
        return { mimeType: 'image/jpeg', ext: 'jpg' };
    }

    // GIF: GIF87a or GIF89a
    const gifHeader = buffer.subarray(0, 6).toString('ascii');
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
        return { mimeType: 'image/gif', ext: 'gif' };
    }

    // WebP: RIFF....WEBP
    if (
        buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return { mimeType: 'image/webp', ext: 'webp' };
    }

    return null;
}

function decodeStrictBase64(rawBase64, options = {}) {
    const maxBase64Bytes = options.maxBase64Bytes || MAX_SINGLE_BASE64_BYTES;
    const maxDecodedBytes = options.maxDecodedBytes || MAX_SINGLE_DECODED_BYTES;

    if (typeof rawBase64 !== 'string' || rawBase64.length === 0) {
        return { ok: false, reason: 'empty_base64' };
    }
    if (Buffer.byteLength(rawBase64, 'utf8') > maxBase64Bytes) {
        return { ok: false, reason: 'base64_exceeds_limit' };
    }

    const compact = rawBase64.replace(/[\r\n\t ]+/g, '');
    if (!compact || compact.length > maxBase64Bytes) {
        return { ok: false, reason: 'empty_or_oversized_base64' };
    }

    // Reject invalid base64 characters and malformed padding
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
        return { ok: false, reason: 'invalid_base64_encoding' };
    }

    const padded = compact.length % 4 === 0
        ? compact
        : compact + '='.repeat(4 - (compact.length % 4));

    const buffer = Buffer.from(padded, 'base64');
    if (!buffer.length) {
        return { ok: false, reason: 'empty_decoded_buffer' };
    }
    if (buffer.length > maxDecodedBytes) {
        return { ok: false, reason: 'decoded_size_exceeds_limit' };
    }

    return { ok: true, buffer };
}

async function validateRasterImageBuffer(buffer, options = {}) {
    const maxDecodedBytes = options.maxDecodedBytes || MAX_SINGLE_DECODED_BYTES;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : IMAGE_DECODE_TIMEOUT_MS;
    const sharpFn = options.sharpImpl || sharp;
    const strictMimeMatch = options.strictMimeMatch !== false;

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return { ok: false, reason: 'empty_buffer' };
    }
    if (buffer.length > maxDecodedBytes) {
        return { ok: false, reason: 'decoded_size_exceeds_limit' };
    }

    const magic = detectImageMagic(buffer);
    if (!magic) {
        return { ok: false, reason: 'unsupported_or_invalid_magic_bytes' };
    }

    if (options.declaredMime) {
        const normalizedDeclared = normalizeRasterMime(options.declaredMime);
        if (!normalizedDeclared) {
            return { ok: false, reason: 'unsupported_declared_mime' };
        }
        if (strictMimeMatch && normalizedDeclared !== magic.mimeType) {
            return {
                ok: false,
                reason: 'declared_magic_mime_mismatch',
                error: `Declared MIME ${normalizedDeclared} does not match detected magic MIME ${magic.mimeType}`,
            };
        }
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const sharpTimeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));

    try {
        const decoded = await withDecodeSlot(async () => {
            // Stage 1: Inspect container metadata before allocating pixel buffers
            const stage1 = sharpFn(buffer, {
                animated: true,
                limitInputPixels: MAX_IMAGE_CUMULATIVE_PIXELS,
                failOn: 'error',
            });
            if (typeof stage1?.timeout === 'function') {
                stage1.timeout({ seconds: sharpTimeoutSeconds });
            }
            const metadata = await stage1.metadata();

            const formatExt = SHARP_FORMAT_TO_EXT[String(metadata?.format || '').toLowerCase()];
            if (!formatExt || formatExt !== magic.ext) {
                const err = new Error(`Image format mismatch: magic=${magic.ext}, sharp=${metadata?.format || 'unknown'}`);
                err.validationReason = 'format_magic_mismatch';
                throw err;
            }

            const width = Number(metadata.width);
            const height = Number(metadata.pageHeight || metadata.height);
            const frames = Math.max(1, Number(metadata.pages || 1));

            if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
                const err = new Error('Invalid image dimensions');
                err.validationReason = 'invalid_dimensions';
                throw err;
            }
            if (width > MAX_IMAGE_WIDTH || height > MAX_IMAGE_HEIGHT) {
                const err = new Error(`Image dimensions ${width}x${height} exceed limit`);
                err.validationReason = 'dimensions_exceed_limit';
                throw err;
            }
            const singleFramePixels = width * height;
            if (singleFramePixels > MAX_IMAGE_PIXELS) {
                const err = new Error(`Image pixel count ${singleFramePixels} exceeds limit`);
                err.validationReason = 'pixel_count_exceeds_limit';
                throw err;
            }
            if (frames > MAX_IMAGE_FRAMES) {
                const err = new Error(`Image frame count ${frames} exceeds limit`);
                err.validationReason = 'frame_count_exceeds_limit';
                throw err;
            }
            const cumulativePixels = singleFramePixels * frames;
            if (cumulativePixels > MAX_IMAGE_CUMULATIVE_PIXELS) {
                const err = new Error(`Image cumulative pixels ${cumulativePixels} exceed limit`);
                err.validationReason = 'cumulative_pixels_exceed_limit';
                throw err;
            }

            // Stage 2: Bounded decode of first frame with native Sharp timeout to prove bitstream validity
            const stage2 = sharpFn(buffer, {
                pages: 1,
                limitInputPixels: MAX_IMAGE_PIXELS,
                failOn: 'error',
            });
            if (typeof stage2?.timeout === 'function') {
                stage2.timeout({ seconds: sharpTimeoutSeconds });
            }
            await stage2
                .resize({ width: 64, height: 64, fit: 'inside', withoutEnlargement: true })
                .raw()
                .toBuffer();

            return {
                width,
                height,
                frames,
            };
        }, { timeoutMs, maxQueueLength: options.maxQueueLength });

        return {
            ok: true,
            sha256,
            mimeType: magic.mimeType,
            ext: magic.ext,
            sizeBytes: buffer.length,
            width: decoded.width,
            height: decoded.height,
            frames: decoded.frames,
        };
    } catch (error) {
        let reason = error?.validationReason || 'decode_failed';
        if (error?.code === 'IMAGE_DECODE_TIMEOUT') reason = 'decode_timeout';
        else if (error?.code === 'IMAGE_DECODE_QUEUE_FULL') reason = 'decode_queue_full';
        return {
            ok: false,
            reason,
            error: error?.message || String(error),
        };
    }
}

function estimateRfc2045Base64Bytes(rawBytes) {
    const safeBytes = Math.max(0, Number(rawBytes) || 0);
    if (safeBytes === 0) return 0;
    const base64Chars = Math.ceil(safeBytes / 3) * 4;
    const lineBreaks = Math.ceil(base64Chars / 76) * 2;
    return base64Chars + lineBreaks;
}

function estimateOutboundMimeBytes({ textBody = '', htmlBody = '', attachments = [] } = {}) {
    let totalBytes = 4096;

    const textRawBytes = Buffer.byteLength(String(textBody || ''), 'utf8');
    const htmlRawBytes = Buffer.byteLength(String(htmlBody || ''), 'utf8');
    if (textRawBytes > 0) {
        totalBytes += 256 + estimateRfc2045Base64Bytes(textRawBytes);
    }
    if (htmlRawBytes > 0) {
        totalBytes += 256 + estimateRfc2045Base64Bytes(htmlRawBytes);
    }

    for (const attachment of attachments || []) {
        let rawSize = 0;
        if (Buffer.isBuffer(attachment?.content) && attachment.content.length > 0) {
            rawSize = attachment.content.length;
        } else if (typeof attachment?.content === 'string' && attachment.content.length > 0) {
            rawSize = Buffer.byteLength(attachment.content, 'utf8');
        } else if (Number.isFinite(attachment?.sizeBytes)) {
            rawSize = Math.max(0, attachment.sizeBytes);
        }
        totalBytes += 512 + estimateRfc2045Base64Bytes(rawSize);
    }

    return totalBytes;
}

module.exports = {
    MAX_HTML_BYTES,
    MAX_EMAIL_TOTAL_DECODED_BYTES,
    MAX_EMAIL_INLINE_IMAGES,
    MAX_CONCURRENT_IMAGE_DECODES,
    MAX_OUTBOUND_MIME_BYTES,
    normalizeRasterMime,
    detectImageMagic,
    decodeStrictBase64,
    validateRasterImageBuffer,
    estimateRfc2045Base64Bytes,
    estimateOutboundMimeBytes,
    withDecodeSlot,
};
