const fs = require('fs');
const path = require('path');
const { TextDecoder } = require('util');

const MAX_SNIFF_BYTES = 4096;

const IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const DOCUMENT_MIMES = Object.freeze([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain',
]);
const AUDIO_MIMES = Object.freeze(['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave']);
const VIDEO_MIMES = Object.freeze(['video/mp4']);
const ATTACHMENT_MIMES = Object.freeze([
    ...IMAGE_MIMES,
    ...DOCUMENT_MIMES,
    ...AUDIO_MIMES,
    ...VIDEO_MIMES,
]);
const ATTACHMENT_EXTENSIONS = Object.freeze([
    '.jpg', '.jpeg', '.png', '.gif', '.webp',
    '.mp3', '.wav', '.mp4',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt',
]);

const MIME_TO_EXTENSION = Object.freeze({
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/wave': '.wav',
    'video/mp4': '.mp4',
    'application/pdf': '.pdf',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.ms-excel': '.xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'text/plain': '.txt',
});

const EXTENSION_TO_MIME = Object.freeze({
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.mp4': 'video/mp4',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.txt': 'text/plain',
});

const MP4_BRANDS = new Set([
    'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9',
    'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'MSNV',
]);
const EXCLUDED_ISO_BMFF_MAJOR_BRANDS = new Set(['qt  ', 'M4A ']);

function mimeToUploadExtension(mime) {
    return MIME_TO_EXTENSION[String(mime || '').toLowerCase()] || '';
}

function extensionToUploadMime(extension) {
    const raw = String(extension || '').toLowerCase();
    const ext = raw.startsWith('.') ? raw : path.extname(raw);
    return EXTENSION_TO_MIME[ext] || '';
}

function isAllowedAttachmentMetadata(mime, filename) {
    const normalizedMime = String(mime || '').toLowerCase();
    const ext = path.extname(String(filename || '')).toLowerCase();
    if (normalizedMime === 'video/mp4') return ext === '.mp4';
    if (ATTACHMENT_MIMES.includes(normalizedMime)) return true;
    if (normalizedMime && normalizedMime !== 'application/octet-stream') return false;
    return ATTACHMENT_EXTENSIONS.includes(ext);
}

function canonicalUploadMime(detectedMime, filename) {
    const normalizedDetected = String(detectedMime || '').toLowerCase();
    if (normalizedDetected === 'application/ole' || normalizedDetected === 'application/zip') {
        return extensionToUploadMime(filename);
    }
    return normalizedDetected;
}

function hasPrefix(buffer, bytes) {
    if (!Buffer.isBuffer(buffer) || buffer.length < bytes.length) return false;
    return bytes.every((byte, index) => buffer[index] === byte);
}

function isZip(buffer) {
    return hasPrefix(buffer, [0x50, 0x4b, 0x03, 0x04])
        || hasPrefix(buffer, [0x50, 0x4b, 0x05, 0x06])
        || hasPrefix(buffer, [0x50, 0x4b, 0x07, 0x08]);
}

function isProbablyUtf8Text(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
    const sample = buffer.subarray(0, MAX_SNIFF_BYTES);
    if (sample.includes(0)) return false;

    try {
        new TextDecoder('utf-8', { fatal: true }).decode(sample);
    } catch {
        return false;
    }

    return Array.from(sample).every((byte) => (
        byte === 0x09
        || byte === 0x0a
        || byte === 0x0d
        || byte >= 0x20
    ));
}

function isMp3Frame(buffer) {
    return buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
}

function isReviewedMp4(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 16) return false;
    if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return false;

    const boxSize = buffer.readUInt32BE(0);
    if (boxSize < 16 || boxSize % 4 !== 0 || boxSize > buffer.length) return false;

    const majorBrand = buffer.subarray(8, 12).toString('ascii');
    if (EXCLUDED_ISO_BMFF_MAJOR_BRANDS.has(majorBrand)) return false;
    if (MP4_BRANDS.has(majorBrand)) return true;

    for (let offset = 16; offset < boxSize; offset += 4) {
        if (MP4_BRANDS.has(buffer.subarray(offset, offset + 4).toString('ascii'))) return true;
    }
    return false;
}

function sniffUploadContent(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { type: 'unknown', mime: '' };

    if (hasPrefix(buffer, [0xff, 0xd8, 0xff])) return { type: 'image', mime: 'image/jpeg' };
    if (hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { type: 'image', mime: 'image/png' };
    if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'))) {
        return { type: 'image', mime: 'image/gif' };
    }
    if (
        buffer.length >= 12
        && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return { type: 'image', mime: 'image/webp' };
    }
    if (
        buffer.length >= 12
        && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WAVE'
    ) {
        return { type: 'audio', mime: 'audio/wav' };
    }
    if (buffer.subarray(0, 3).toString('ascii') === 'ID3' || isMp3Frame(buffer)) {
        return { type: 'audio', mime: 'audio/mpeg' };
    }
    if (isReviewedMp4(buffer)) return { type: 'video', mime: 'video/mp4' };
    if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') return { type: 'document', mime: 'application/pdf' };
    if (hasPrefix(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
        return { type: 'document', mime: 'application/ole' };
    }
    if (isZip(buffer)) return { type: 'document', mime: 'application/zip' };
    if (isProbablyUtf8Text(buffer)) return { type: 'document', mime: 'text/plain' };
    return { type: 'unknown', mime: '' };
}

function validateUploadBuffer(buffer, { filename = '', mimetype = '', kind = 'attachment' } = {}) {
    const detected = sniffUploadContent(buffer);
    const normalizedMime = String(mimetype || '').toLowerCase();
    const ext = path.extname(String(filename || '')).toLowerCase();

    if (kind === 'image') {
        if (IMAGE_MIMES.includes(detected.mime)) return { ok: true, detected };
        return { ok: false, detected, error: '不支持的图片类型。仅支持：JPG/PNG/GIF/WebP' };
    }

    if (IMAGE_MIMES.includes(detected.mime)) return { ok: true, detected };
    if (AUDIO_MIMES.includes(detected.mime) && ['.mp3', '.wav'].includes(ext)) return { ok: true, detected };
    if (detected.mime === 'video/mp4' && ext === '.mp4') return { ok: true, detected };
    if (detected.mime === 'application/pdf') return { ok: true, detected };
    if (detected.mime === 'text/plain' && (normalizedMime === 'text/plain' || ext === '.txt')) return { ok: true, detected };
    if (detected.mime === 'application/ole' && ['.doc', '.xls'].includes(ext)) return { ok: true, detected };
    if (detected.mime === 'application/zip' && ['.docx', '.xlsx'].includes(ext)) return { ok: true, detected };

    return { ok: false, detected, error: '不支持的文件类型。仅支持：图片、音频、MP4 视频、PDF、Word、Excel、文本文件' };
}

function validateUploadFile(filePath, options = {}) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const buffer = Buffer.alloc(MAX_SNIFF_BYTES);
        const bytesRead = fs.readSync(fd, buffer, 0, MAX_SNIFF_BYTES, 0);
        return validateUploadBuffer(buffer.subarray(0, bytesRead), options);
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = {
    IMAGE_MIMES,
    DOCUMENT_MIMES,
    AUDIO_MIMES,
    VIDEO_MIMES,
    ATTACHMENT_MIMES,
    ATTACHMENT_EXTENSIONS,
    isAllowedAttachmentMetadata,
    canonicalUploadMime,
    mimeToUploadExtension,
    extensionToUploadMime,
    sniffUploadContent,
    validateUploadBuffer,
    validateUploadFile,
};
