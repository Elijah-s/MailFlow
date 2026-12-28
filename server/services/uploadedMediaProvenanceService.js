'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { UploadedMediaRecord } = require('../models');

function isIgnorableNonProdDbError(error) {
    if (process.env.NODE_ENV === 'production') return false;
    const name = String(error?.name || '');
    const code = String(error?.original?.code || error?.parent?.code || error?.code || '');
    return (
        name === 'SequelizeConnectionRefusedError'
        || name === 'SequelizeConnectionError'
        || name === 'SequelizeHostNotFoundError'
        || code === 'ECONNREFUSED'
        || code === '42P01'
    );
}

function computeBufferSha256(buffer) {
    if (!Buffer.isBuffer(buffer)) return null;
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function computeFileSha256BestEffort(filePath) {
    if (!filePath) return null;
    try {
        return await new Promise((resolve, reject) => {
            const hash = crypto.createHash('sha256');
            const stream = fs.createReadStream(filePath);
            stream.on('data', (chunk) => hash.update(chunk));
            stream.on('error', reject);
            stream.on('end', () => resolve(hash.digest('hex')));
        });
    } catch {
        return null;
    }
}

async function recordUploadedMedia({
    storedName,
    userId = null,
    kind = 'attachment',
    buffer = null,
    filePath = null,
    sha256 = null,
    mimeType = null,
    sizeBytes = 0,
} = {}) {
    const cleanName = path.basename(String(storedName || '').trim());
    if (!cleanName || cleanName !== String(storedName || '').trim()) {
        return false;
    }

    const digest = sha256 || computeBufferSha256(buffer) || await computeFileSha256BestEffort(filePath);
    const parsedUserId = Number.isInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;
    const normalizedKind = kind === 'image' ? 'image' : 'attachment';
    const safeSize = Number.isFinite(Number(sizeBytes)) && Number(sizeBytes) >= 0 ? Math.floor(Number(sizeBytes)) : 0;

    if (!UploadedMediaRecord || typeof UploadedMediaRecord.upsert !== 'function') {
        return false;
    }

    try {
        await UploadedMediaRecord.upsert({
            storedName: cleanName,
            uploadedByUserId: parsedUserId,
            kind: normalizedKind,
            sha256: digest,
            mimeType: mimeType ? String(mimeType).slice(0, 120) : null,
            sizeBytes: safeSize,
        });
        return true;
    } catch (error) {
        if (isIgnorableNonProdDbError(error)) {
            console.warn(`[UploadedMedia] Skipped provenance record in non-production (DB unavailable): ${error.message}`);
            return false;
        }
        throw error;
    }
}

async function verifyFlatUploadProvenance({
    storedName,
    actorUserId = null,
    allowedAttachmentNames = null,
    model = UploadedMediaRecord,
} = {}) {
    const cleanName = path.basename(String(storedName || '').trim());
    if (!cleanName || cleanName !== String(storedName || '').trim()) {
        return { ok: false, reason: 'invalid_stored_name' };
    }

    if (allowedAttachmentNames instanceof Set && allowedAttachmentNames.has(cleanName)) {
        return { ok: true, source: 'source_email_attachment' };
    }

    if (!model || typeof model.findByPk !== 'function') {
        return { ok: false, reason: 'provenance_store_unavailable' };
    }

    const record = await model.findByPk(cleanName);
    if (!record) {
        return { ok: false, reason: 'upload_provenance_not_found' };
    }

    const ownerId = record.uploadedByUserId !== null && record.uploadedByUserId !== undefined
        ? Number(record.uploadedByUserId)
        : null;
    const actorId = actorUserId !== null && actorUserId !== undefined
        ? Number(actorUserId)
        : null;

    if (!Number.isInteger(ownerId) || ownerId <= 0) {
        return { ok: false, reason: 'upload_provenance_owner_missing' };
    }
    if (!Number.isInteger(actorId) || actorId <= 0) {
        return { ok: false, reason: 'upload_provenance_actor_missing' };
    }
    if (ownerId !== actorId) {
        return { ok: false, reason: 'upload_provenance_owner_mismatch' };
    }

    const recordSha = typeof record.sha256 === 'string' ? record.sha256.trim().toLowerCase() : '';
    const recordSize = Number(record.sizeBytes);
    if (!/^[0-9a-f]{64}$/.test(recordSha) || !Number.isSafeInteger(recordSize) || recordSize <= 0) {
        return { ok: false, reason: 'upload_provenance_integrity_missing' };
    }

    return {
        ok: true,
        source: 'uploaded_media_record',
        record,
    };
}

module.exports = {
    recordUploadedMedia,
    verifyFlatUploadProvenance,
};
