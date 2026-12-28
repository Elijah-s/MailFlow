#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { QueryTypes } = require('sequelize');
const models = require('../models');
const { tryAcquireAdvisoryLock } = require('../services/dbLocks');
const {
    externalizeInlineImagesInHtml,
    extractReferencedMailInlineRefIds,
    scanImgSrcAttributes,
    applyAttributeReplacements,
} = require('../services/mailInlineImageHtml');
const {
    buildObjectRelativePath,
    getUploadsRoot,
    statVerifiedObject,
} = require('../services/mailInlineImageStore');

const BATCH_MANIFEST_SCHEMA = 'mailflow-inline-batch/v2';
const history=require('../services/historyProjection');
const OFFSITE_RECEIPT_SCHEMA = 'mailflow-offsite-receipt/v1';
const PG_ADVISORY_LOCK_KEY = 'mailflow:inline-images-migration:v1';
const DEFAULT_SCAN_ROWS = 25;
const DEFAULT_SCAN_MAX_BYTES = 32 * 1024 * 1024;
const SAFE_BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,80}$/;

function sha256String(value) {
    return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function atomicWriteFile(filePath, content, mode = 0o600) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmpPath, 'wx', mode);
    try {
        if (Buffer.isBuffer(content)) {
            fs.writeSync(fd, content);
        } else {
            fs.writeSync(fd, String(content), null, 'utf8');
        }
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    try { fs.linkSync(tmpPath,filePath); } finally { fs.unlinkSync(tmpPath); }
}

function loadRollbackKey(keyFilePath) {
    if (!keyFilePath) {
        throw new Error('Rollback key file is required (--rollback-key-file or MAIL_INLINE_ROLLBACK_KEY_FILE)');
    }
    const resolved = path.resolve(keyFilePath);
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Rollback key file must be a regular non-symlink file: ${resolved}`);
    }
    const raw = fs.readFileSync(resolved, 'utf8').trim();
    let keyBuffer;
    if (/^[0-9a-f]{64}$/i.test(raw)) {
        keyBuffer = Buffer.from(raw, 'hex');
    } else {
        const b64 = Buffer.from(raw, 'base64');
        if (b64.length === 32) {
            keyBuffer = b64;
        } else {
            throw new Error('Rollback key must be 32 raw bytes encoded as 64-char hex or base64');
        }
    }
    if (keyBuffer.length !== 32) {
        throw new Error('Rollback key must decode to exactly 32 bytes (AES-256-GCM)');
    }
    return keyBuffer;
}

function encryptRollbackPayload(payloadObject, keyBuffer, aadText) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
    cipher.setAAD(Buffer.from(aadText, 'utf8'));
    const plaintext = Buffer.from(JSON.stringify(payloadObject), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from('MMIR1', 'ascii'), iv, authTag, ciphertext]);
}

function decryptRollbackPayload(encryptedBuffer, keyBuffer, aadText) {
    if (!Buffer.isBuffer(encryptedBuffer) || encryptedBuffer.length < 5 + 12 + 16 + 2) {
        throw new Error('Rollback archive is truncated or corrupt');
    }
    if (encryptedBuffer.subarray(0, 5).toString('ascii') !== 'MMIR1') {
        throw new Error('Rollback archive magic header mismatch');
    }
    const iv = encryptedBuffer.subarray(5, 17);
    const authTag = encryptedBuffer.subarray(17, 33);
    const ciphertext = encryptedBuffer.subarray(33);
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
    decipher.setAAD(Buffer.from(aadText, 'utf8'));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
}

function reconstructHtmlFromOccurrences(currentHtml, occurrences, direction) {
    // direction === 'forward': originalAttrRaw -> replacementAttrRaw (verify against targetHtmlSha256)
    // direction === 'rollback': replacementAttrRaw -> originalAttrRaw (verify against originalHtmlSha256)
    const attrs = scanImgSrcAttributes(currentHtml);
    const replacements = [];
    for (const occ of occurrences) {
        const attr = attrs[occ.occurrenceIndex];
        if (!attr) {
            throw new Error(`Occurrence index ${occ.occurrenceIndex} not found in HTML`);
        }
        const expectedRaw = direction === 'forward' ? occ.originalAttrRaw : occ.replacementAttrRaw;
        const targetRaw = direction === 'forward' ? occ.replacementAttrRaw : occ.originalAttrRaw;
        if (attr.rawAttrSlice !== expectedRaw) {
            throw new Error(`Occurrence ${occ.occurrenceIndex} attribute mismatch during ${direction} reconstruction`);
        }
        replacements.push({
            attrStart: attr.attrStart,
            attrEnd: attr.attrEnd,
            replacementAttr: targetRaw,
        });
    }
    return applyAttributeReplacements(currentHtml, replacements);
}

/**
 * Acquire BOTH a pinned dedicated-connection PostgreSQL session advisory lock
 * (via dbLocks.tryAcquireAdvisoryLock with heartbeat + connection-loss detection)
 * AND a local lockfile. The PG lock stays bound to one dedicated connection for
 * the entire migration run so pool recycling can never drop or leak the lock.
 */
async function acquireMigrationLocks(sequelize, batchRoot) {
    fs.mkdirSync(batchRoot, { recursive: true, mode: 0o700 });
    const lockFile = path.join(batchRoot, '.migration.lock');
    let lockFd = null;
    try {
        lockFd = fs.openSync(lockFile, 'wx', 0o600);
        fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
    } catch (err) {
        if (err && err.code === 'EEXIST') {
            throw new Error(`Another inline-images migration process holds lockfile: ${lockFile}`);
        }
        throw err;
    }

    const releaseLocalLock = () => {
        if (lockFd !== null) {
            try { fs.closeSync(lockFd); } catch { /* ignore */ }
            lockFd = null;
            try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
        }
    };

    let lockLostError = null;
    let pgLock = null;
    try {
        const lockSequelize = sequelize === models.sequelize && models.sourceMutationSequelize
            ? models.sourceMutationSequelize
            : sequelize;
        pgLock = await tryAcquireAdvisoryLock(lockSequelize, PG_ADVISORY_LOCK_KEY, {
            onLost(err) {
                lockLostError = err instanceof Error ? err : new Error(String(err || 'PG advisory lock lost'));
            },
            heartbeatIntervalMs: 5000,
            heartbeatTimeoutMs: 3000,
        });
        if (!pgLock?.acquired) {
            throw new Error(`Could not acquire PostgreSQL advisory lock (${PG_ADVISORY_LOCK_KEY})`);
        }
    } catch (error) {
        releaseLocalLock();
        throw error;
    }

    return {
        assertHeld() {
            if (lockLostError || pgLock?.isLost?.()) {
                throw new Error(
                    `PostgreSQL migration advisory lock connection lost — aborting immediately: ${lockLostError?.message || 'connection closed'}`
                );
            }
        },
        async release() {
            let releaseError = null;
            if (pgLock) {
                try {
                    await pgLock.release();
                } catch (err) {
                    releaseError = err;
                }
            }
            releaseLocalLock();
            if (releaseError) {
                throw releaseError;
            }
        },
    };
}

/**
 * Byte-and-row bounded candidate scanner.
 * Fetches lightweight (id, octet_length(htmlBody)) metadata first, packs a page
 * capped at BOTH `<= maxRows` AND `<= maxBatchBytes`, then fetches full `htmlBody`
 * only for those exact IDs so memory stays strictly bounded even on 30MB+ emails.
 */
async function fetchBoundedCandidateBatch(sequelize, {
    afterId = 0,
    maxRows = DEFAULT_SCAN_ROWS,
    maxBatchBytes = DEFAULT_SCAN_MAX_BYTES,
}) {
    const metaRows = await sequelize.query(
        `SELECT "id", octet_length("htmlBody") AS "htmlBytes"
         FROM "Emails"
         WHERE "id" > :afterId
           AND "htmlBody" IS NOT NULL
           AND position('data:image/' in lower("htmlBody")) > 0
         ORDER BY "id" ASC
         LIMIT :limit`,
        {
            replacements: { afterId, limit: maxRows },
            type: QueryTypes.SELECT,
        }
    );

    if (!metaRows || metaRows.length === 0) {
        return { rows: [], lastScannedId: afterId };
    }

    const selectedIds = [];
    let accumulatedBytes = 0;
    let lastScannedId = afterId;

    for (const meta of metaRows) {
        const bytes = Number(meta.htmlBytes || 0);
        if (!selectedIds.length && bytes>maxBatchBytes) throw Error('INLINE_OVERSIZE '+meta.id);
        if (accumulatedBytes + bytes > maxBatchBytes) {
            break;
        }
        selectedIds.push(Number(meta.id));
        accumulatedBytes += bytes;
        lastScannedId = Number(meta.id);
    }

    const fullRows = await sequelize.query(
        `SELECT "id", "htmlBody"
         FROM "Emails"
         WHERE "id" IN (:ids)
         ORDER BY "id" ASC`,
        {
            replacements: { ids: selectedIds },
            type: QueryTypes.SELECT,
        }
    );

    return { rows: fullRows, lastScannedId };
}

function getDbIdentity(sequelize) {
    const cfg = sequelize?.config || {};
    return {
        dbName: String(cfg.database || process.env.DB_NAME || 'mailflow'),
        dbHost: String(cfg.host || process.env.DB_HOST || 'localhost'),
        env: String(process.env.NODE_ENV || 'development'),
    };
}

function validateBatchId(batchId) {
    const clean = String(batchId || '').trim();
    if (!SAFE_BATCH_ID_RE.test(clean)) {
        throw new Error(`Invalid --batch-id "${batchId}". Must match ${SAFE_BATCH_ID_RE}`);
    }
    return clean;
}

async function runDryRun({ sequelize, afterId = 0, limit = 100, maxBatchBytes = DEFAULT_SCAN_MAX_BYTES }) {
    let cursor = afterId;
    let scannedEmails = 0;
    let rewritableEmails = 0;
    let totalImages = 0;
    let totalDecodedBytes = 0;
    let estimatedDbSavingsBytes = 0;
    const uniqueObjects = new Map();
    const skippedReasons = {};

    while (scannedEmails < limit) {
        const remaining = limit - scannedEmails;
        const pageLimit = Math.min(DEFAULT_SCAN_ROWS, remaining);
        const { rows, lastScannedId } = await fetchBoundedCandidateBatch(sequelize, {
            afterId: cursor,
            maxRows: pageLimit,
            maxBatchBytes,
        });
        if (rows.length === 0) break;
        cursor = lastScannedId;

        for (const row of rows) {
            scannedEmails += 1;
            const beforeBytes = Buffer.byteLength(row.htmlBody || '', 'utf8');
            const result = await externalizeInlineImagesInHtml(row.htmlBody, { dryRun: true });
            if (result.status === 'rewritten') {
                rewritableEmails += 1;
                totalImages += result.stats.externalizedCount;
                totalDecodedBytes += result.stats.totalDecodedBytes;
                const afterBytes = Buffer.byteLength(result.htmlBody || '', 'utf8');
                estimatedDbSavingsBytes += Math.max(0, beforeBytes - afterBytes);
                for (const ref of result.refs) {
                    uniqueObjects.set(ref.sha256, ref.sizeBytes);
                }
            } else if (result.status === 'aborted') {
                skippedReasons[result.reason] = (skippedReasons[result.reason] || 0) + 1;
            }
            for (const skip of result.skipped || []) {
                skippedReasons[skip.reason] = (skippedReasons[skip.reason] || 0) + 1;
            }
        }
    }

    let uniqueDiskBytes = 0;
    for (const size of uniqueObjects.values()) uniqueDiskBytes += size;

    return {
        mode: 'dry-run',
        afterId,
        nextAfterId: cursor,
        scannedEmails,
        rewritableEmails,
        totalImages,
        uniqueObjectCount: uniqueObjects.size,
        uniqueDiskBytes,
        totalDecodedBytes,
        estimatedDbSavingsBytes,
        skippedReasons,
    };
}

async function runPrepare({
    sequelize,
    EmailInlineImageRef,
    batchId,
    batchRoot,
    uploadsRoot,
    rollbackKeyFile,
    afterId = 0,
    limit = 20,
    maxBatchBytes = DEFAULT_SCAN_MAX_BYTES,
}) {
    const cleanBatchId = validateBatchId(batchId);
    const keyBuffer = loadRollbackKey(rollbackKeyFile);
    const batchDir = path.join(batchRoot, cleanBatchId);
    const locks = await acquireMigrationLocks(sequelize, batchRoot);

    try {
        // Atomic non-overwriting batch directory creation
        try {
            fs.mkdirSync(batchDir, { mode: 0o700 });
        } catch (err) {
            if (err && err.code === 'EEXIST') {
                throw new Error(`Batch directory already exists (refusing to overwrite): ${batchDir}`);
            }
            throw err;
        }

        const dbIdentity = getDbIdentity(sequelize);
        const entries = [];
        const rollbackRecords = [];
        const uniqueObjects = new Map();
        const skippedReasons = {};
        let cursor = afterId;
        let scannedEmails = 0;
        let totalDecodedBytes = 0;
        let estimatedSavingsBytes = 0;

        if (limit>0) {
            const remaining = limit - scannedEmails;
            const pageLimit = Math.min(DEFAULT_SCAN_ROWS, remaining);
            const { rows, lastScannedId } = await fetchBoundedCandidateBatch(sequelize, {
                afterId: cursor,
                maxRows: pageLimit,
                maxBatchBytes,
            });
            cursor = lastScannedId;

            for (const row of rows) {
                locks.assertHeld();
                scannedEmails += 1;
                const existingRefs = await EmailInlineImageRef.findAll({
                    where: { emailId: row.id },
                    attributes: ['refId', 'sha256'],
                    raw: true,
                });
                const existingRefsBySha256 = new Map(
                    existingRefs.map((r) => [String(r.sha256).trim().toLowerCase(), r])
                );
                const existingRefIds = new Set(
                    existingRefs.map((r) => String(r.refId).toLowerCase())
                );

                const result = await externalizeInlineImagesInHtml(row.htmlBody, {
                    uploadsRoot,
                    existingRefsBySha256,
                    dryRun: false,
                });

                for (const skip of result.skipped || []) {
                    skippedReasons[skip.reason] = (skippedReasons[skip.reason] || 0) + 1;
                }
                if (result.status !== 'rewritten') {
                    if (result.status === 'aborted') {
                        skippedReasons[result.reason] = (skippedReasons[result.reason] || 0) + 1;
                    }
                    continue;
                }

                const originalHtmlSha256 = sha256String(row.htmlBody);
                const targetHtmlSha256 = sha256String(result.htmlBody);
                const beforeBytes = Buffer.byteLength(row.htmlBody, 'utf8');
                const afterBytes = Buffer.byteLength(result.htmlBody, 'utf8');
                totalDecodedBytes += result.stats.totalDecodedBytes;
                estimatedSavingsBytes += Math.max(0, beforeBytes - afterBytes);

                for (const ref of result.refs) {
                    uniqueObjects.set(ref.sha256, {
                        storageVersion: 1,
                        sha256: ref.sha256,
                        ext: ref.ext,
                        sizeBytes: ref.sizeBytes,
                        relativePath: `mail-inline/v1/${buildObjectRelativePath(ref.sha256, ref.ext).split(path.sep).join('/')}`,
                    });
                }

                const taggedRefs = result.refs.map((ref) => ({
                    ...ref,
                    preExisting: existingRefIds.has(String(ref.refId).toLowerCase()),
                }));

                entries.push({
                    emailId: Number(row.id),
                    originalHtmlSha256,
                    targetHtmlSha256,
                    refs: taggedRefs,
                    occurrenceCount: result.occurrences.length,
                    beforeBytes,
                    afterBytes,
                });

                rollbackRecords.push({
                    emailId: Number(row.id),
                    originalHtmlSha256,
                    targetHtmlSha256,
                    occurrences: result.occurrences,
                });
            }
        }

        const objectsList = Array.from(uniqueObjects.values()).sort((a, b) => a.sha256.localeCompare(b.sha256));
        const objectsJsonl = objectsList.map((o) => JSON.stringify(o)).join('\n') + (objectsList.length ? '\n' : '');
        const objectsFile = path.join(batchDir, 'objects.jsonl');
        atomicWriteFile(objectsFile, objectsJsonl, 0o600);
        const objectsSha256 = sha256File(objectsFile);

        const manifest = {
            schema: BATCH_MANIFEST_SCHEMA,
            batchId: cleanBatchId,
            ...dbIdentity,
            preparedAt: new Date().toISOString(),
            afterId,
            nextAfterId: cursor,
            scannedEmails,
            emailCount: entries.length,
            uniqueObjectCount: objectsList.length,
            objectsSha256,
            totalDecodedBytes,
            estimatedSavingsBytes,
            skippedReasons,
            entries,
        };
        const manifestFile = path.join(batchDir, 'manifest.json');
        atomicWriteFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 0o600);
        const manifestSha256 = sha256File(manifestFile);

        const aad = `${cleanBatchId}|${dbIdentity.dbName}|${manifestSha256}`;
        const rollbackEncrypted = encryptRollbackPayload(
            {
                schema: 'mailflow-inline-rollback/v1',
                batchId: cleanBatchId,
                manifestSha256,
                records: rollbackRecords,
            },
            keyBuffer,
            aad
        );
        const rollbackFile = path.join(batchDir, 'rollback.enc');
        atomicWriteFile(rollbackFile, rollbackEncrypted, 0o600);
        const rollbackEncSha256 = sha256File(rollbackFile);

        const seal = {
            schema: 'mailflow-inline-batch-seal/v1',
            batchId: cleanBatchId,
            ...dbIdentity,
            manifestSha256,
            objectsSha256,
            rollbackEncSha256,
            sealedAt: new Date().toISOString(),
        };
        atomicWriteFile(path.join(batchDir, 'batch-seal.json'), JSON.stringify(seal, null, 2) + '\n', 0o600);

        return {
            mode: 'prepare',
            batchId: cleanBatchId,
            batchDir,
            nextAfterId: cursor,
            scannedEmails,
            emailCount: entries.length,
            uniqueObjectCount: objectsList.length,
            objectsSha256,
            manifestSha256,
            rollbackEncSha256,
            estimatedSavingsBytes,
            skippedReasons,
        };
    } finally {
        await locks.release();
    }
}

function loadAndVerifyBatchFiles(batchDir, expectedBatchId, expectedDbIdentity, rollbackKeyFile) {
    if (fs.lstatSync(batchDir).isSymbolicLink()) throw Error('HISTORY_PROTECTED');
    const sealPath = path.join(batchDir, 'batch-seal.json');
    const manifestPath = path.join(batchDir, 'manifest.json');
    const objectsPath = path.join(batchDir, 'objects.jsonl');
    const rollbackPath = path.join(batchDir, 'rollback.enc');

    for (const p of [sealPath, manifestPath, objectsPath, rollbackPath]) {
        if (!fs.existsSync(p) || !fs.lstatSync(p).isFile()) {
            throw new Error(`Required batch artifact missing: ${p}`);
        }
    }

    const seal = JSON.parse(fs.readFileSync(sealPath, 'utf8'));
    if (seal.batchId !== expectedBatchId) {
        throw new Error(`Batch seal batchId mismatch: expected=${expectedBatchId}, actual=${seal.batchId}`);
    }
    if (seal.dbName !== expectedDbIdentity.dbName || seal.env !== expectedDbIdentity.env) {
        throw new Error(
            `Batch seal DB/env mismatch: seal=(${seal.dbName},${seal.env}), current=(${expectedDbIdentity.dbName},${expectedDbIdentity.env})`
        );
    }

    const actualManifestSha = sha256File(manifestPath);
    if (actualManifestSha !== seal.manifestSha256) {
        throw new Error('manifest.json sha256 mismatch against batch-seal.json');
    }
    const actualObjectsSha = sha256File(objectsPath);
    if (actualObjectsSha !== seal.objectsSha256) {
        throw new Error('objects.jsonl sha256 mismatch against batch-seal.json');
    }
    const actualRollbackSha = sha256File(rollbackPath);
    if (actualRollbackSha !== seal.rollbackEncSha256) {
        throw new Error('rollback.enc sha256 mismatch against batch-seal.json');
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (![BATCH_MANIFEST_SCHEMA,'mailflow-inline-batch/v1'].includes(manifest.schema) || manifest.batchId !== expectedBatchId) {
        throw new Error('Invalid manifest schema or batchId');
    }

    if (manifest.objectsSha256!==seal.objectsSha256) throw Error('Object manifest mismatch');
    const objects = fs.readFileSync(objectsPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));

    const keyBuffer = loadRollbackKey(rollbackKeyFile);
    const aad = `${expectedBatchId}|${seal.dbName}|${seal.manifestSha256}`;
    const rollbackData = decryptRollbackPayload(fs.readFileSync(rollbackPath), keyBuffer, aad);
    if (rollbackData.batchId !== expectedBatchId || rollbackData.manifestSha256 !== seal.manifestSha256) {
        throw new Error('Decrypted rollback payload does not match batch seal');
    }

    return {
        seal,
        manifest,
        objects,
        rollbackData,
    };
}

async function verifyObjectsInRoot(objects, uploadsRoot, label) {
    let verifiedBytes = 0;
    for (const obj of objects) {
        try {
            const stat = await statVerifiedObject({
                sha256: obj.sha256,
                ext: obj.ext,
                expectedSizeBytes: obj.sizeBytes,
                uploadsRoot,
                verifyHash: true,
            });
            verifiedBytes += stat.sizeBytes;
        } catch (err) {
            throw new Error(`[${label}] Object verification failed for ${obj.relativePath}: ${err.message}`);
        }
    }
    return { verifiedCount: objects.length, verifiedBytes };
}

async function runVerify({
    sequelize,
    batchId,
    batchRoot,
    uploadsRoot,
    mirrorUploadsRoot = null,
    rollbackKeyFile,
}) {
    const cleanBatchId = validateBatchId(batchId);
    const batchDir = path.join(batchRoot, cleanBatchId);
    const dbIdentity = getDbIdentity(sequelize);
    const { seal, manifest, objects, rollbackData } = loadAndVerifyBatchFiles(
        batchDir,
        cleanBatchId,
        dbIdentity,
        rollbackKeyFile
    );

    if (rollbackData.records.length !== manifest.entries.length) {
        throw new Error('Rollback record count does not match manifest entries');
    }

    const liveCheck = await verifyObjectsInRoot(objects, uploadsRoot, 'live-uploads');
    let mirrorCheck = null;
    if (mirrorUploadsRoot) {
        mirrorCheck = await verifyObjectsInRoot(objects, mirrorUploadsRoot, 'mirror-uploads');
    }

    const verifiedPayload = {
        schema: 'mailflow-inline-batch-verified/v1',
        batchId: cleanBatchId,
        manifestSha256: seal.manifestSha256,
        objectsSha256: seal.objectsSha256,
        rollbackEncSha256: seal.rollbackEncSha256,
        verifiedObjectCount: liveCheck.verifiedCount,
        verifiedBytes: liveCheck.verifiedBytes,
        mirrorVerified: Boolean(mirrorCheck),
        verifiedAt: new Date().toISOString(),
    };
    const receipt=path.join(batchDir,'verified.json');
    if (fs.existsSync(receipt)) {
        const prior=JSON.parse(fs.readFileSync(receipt,'utf8'));
        if (prior.manifestSha256!==seal.manifestSha256 || prior.objectsSha256!==seal.objectsSha256 || prior.rollbackEncSha256!==seal.rollbackEncSha256) throw Error('HISTORY_PROTECTED');
    } else if (mirrorCheck) atomicWriteFile(receipt, JSON.stringify(verifiedPayload, null, 2) + '\n', 0o600);

    return {
        mode: 'verify',
        ...verifiedPayload,
    };
}

function verifyOffsiteReceiptForBatch({ receiptPath, offsiteManifestPath, objects, seal, batchId = null }) {
    if (!receiptPath) {
        throw new Error('--offsite-receipt is strictly required for --apply (cannot be skipped)');
    }
    const resolvedReceipt = path.resolve(receiptPath);
    if (!fs.existsSync(resolvedReceipt)) {
        throw new Error(`Offsite receipt not found: ${resolvedReceipt}`);
    }
    const receipt = JSON.parse(fs.readFileSync(resolvedReceipt, 'utf8'));
    if (receipt.schema !== OFFSITE_RECEIPT_SCHEMA) {
        throw new Error(`Invalid offsite receipt schema: ${receipt.schema}`);
    }
    if (
        batchId
        && receipt.batchId !== undefined
        && receipt.batchId !== null
        && String(receipt.batchId).trim() !== ''
        && String(receipt.batchId).trim() !== batchId
    ) {
        throw new Error(`Offsite receipt batchId (${receipt.batchId}) does not match target batchId (${batchId})`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(receipt.backupDate || ''))) {
        throw new Error(`Invalid backupDate in offsite receipt: ${receipt.backupDate}`);
    }
    if (!/^[0-9a-f]{64}$/.test(String(receipt.manifestSha256 || ''))) {
        throw new Error('Invalid manifestSha256 in offsite receipt');
    }
    if (!Number.isSafeInteger(receipt.verifiedObjectCount) || receipt.verifiedObjectCount < objects.length) {
        throw new Error(
            `Offsite receipt verifiedObjectCount (${receipt.verifiedObjectCount}) is less than batch unique objects (${objects.length})`
        );
    }

    // Coverage check: either the receipt directly seals this batch's objects.jsonl sha256,
    // OR an accompanying offsite inline-images-manifest.jsonl matches receipt.manifestSha256
    // and contains every (sha256, ext, sizeBytes) object in this batch.
    if (receipt.manifestSha256 === seal.objectsSha256) {
        return receipt;
    }

    const candidateManifestPath = offsiteManifestPath
        || path.join(path.dirname(resolvedReceipt), 'inline-images-manifest.jsonl');
    if (!fs.existsSync(candidateManifestPath)) {
        throw new Error(
            `Offsite receipt manifestSha256 does not match batch objectsSha256 and paired offsite manifest is missing: ${candidateManifestPath}`
        );
    }
    const actualOffsiteManifestSha = sha256File(candidateManifestPath);
    if (actualOffsiteManifestSha !== receipt.manifestSha256) {
        throw new Error('Paired offsite manifest sha256 does not match offsite-receipt.json');
    }

    const coveredMap = new Map();
    const lines = fs.readFileSync(candidateManifestPath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
        const entry = JSON.parse(line);
        coveredMap.set(`${entry.sha256}:${entry.ext}`, entry.sizeBytes);
    }
    for (const obj of objects) {
        const coveredSize = coveredMap.get(`${obj.sha256}:${obj.ext}`);
        if (coveredSize !== obj.sizeBytes) {
            throw new Error(`Batch object ${obj.relativePath} is NOT covered by verified offsite manifest`);
        }
    }

    return receipt;
}

async function runApply() { throw Error('HISTORY_PROTECTED'); }
async function runRollback() { throw Error('HISTORY_PROTECTED'); }
async function activateProjection({
    sequelize,
    EmailInlineImageRef,
    batchId,
    batchRoot,
    uploadsRoot,
    mirrorUploadsRoot,
    offsiteReceiptPath,
    offsiteManifestPath = null,
    rollbackKeyFile,
}) {
    const cleanBatchId = validateBatchId(batchId);
    const batchDir = path.join(batchRoot, cleanBatchId);
    const dbIdentity = getDbIdentity(sequelize);

    if (!mirrorUploadsRoot) {
        throw new Error('--mirror-uploads-root is strictly required for --apply (cannot be skipped)');
    }

    if (process.env.MAIL_INLINE_HISTORY_ENABLED!=='true') throw Error('HISTORY_PROTECTED');
    // Mandatory 5-check gate BEFORE acquiring locks or mutating DB
    const { seal, manifest, objects, rollbackData } = loadAndVerifyBatchFiles(
        batchDir,
        cleanBatchId,
        dbIdentity,
        rollbackKeyFile
    );

    if (manifest.schema!==BATCH_MANIFEST_SCHEMA || !manifest.entries.length || Object.keys(manifest.skippedReasons||{}).length) throw Error('HISTORY_PROTECTED');
    const verifiedPath = path.join(batchDir, 'verified.json');
    if (!fs.existsSync(verifiedPath)) {
        throw new Error('Batch has not been verified (--verify must pass before --apply)');
    }
    const verified = JSON.parse(fs.readFileSync(verifiedPath, 'utf8'));
    if (!verified.mirrorVerified || verified.batchId!==cleanBatchId || verified.objectsSha256!==seal.objectsSha256 || verified.manifestSha256 !== seal.manifestSha256 || verified.rollbackEncSha256 !== seal.rollbackEncSha256) {
        throw new Error('verified.json does not match current batch seal');
    }

    // Gate 3 & 4: live uploads AND local backup mirror both verified (size + sha256)
    await verifyObjectsInRoot(objects, uploadsRoot, 'apply-gate-live');
    await verifyObjectsInRoot(objects, mirrorUploadsRoot, 'apply-gate-mirror');

    // Gate 5: verified offsite receipt covering all objects in this batch
    const offsiteReceipt = verifyOffsiteReceiptForBatch({
        receiptPath: offsiteReceiptPath,
        offsiteManifestPath,
        objects,
        seal,
        batchId: cleanBatchId,
    });

    const rollbackByEmailId = new Map(rollbackData.records.map((r) => [Number(r.emailId), r]));
    const locks = await acquireMigrationLocks(sequelize, batchRoot);

    const stats = {
        applied: 0,
        alreadyApplied: 0,
        skippedDrift: 0,
        failed: 0,
        details: [],
    };

    try {
        for (const entry of manifest.entries) {
            locks.assertHeld();
            const rollbackRec = rollbackByEmailId.get(Number(entry.emailId));
            if (!rollbackRec) {
                throw new Error(`Missing rollback record for emailId=${entry.emailId}`);
            }

            await sequelize.transaction(async (transaction) => {
                const lockedRows = await sequelize.query(
                    `SELECT "id", "htmlBody" FROM "Emails" WHERE "id" = :id FOR UPDATE`,
                    {
                        replacements: { id: entry.emailId },
                        type: QueryTypes.SELECT,
                        transaction,
                    }
                );
                const row = lockedRows?.[0];
                if (!row || sha256String(row.htmlBody)!==entry.originalHtmlSha256 || Buffer.byteLength(row.htmlBody)!==entry.beforeBytes) throw Error('INLINE_SOURCE_CHANGED');
                const targetHtml = reconstructHtmlFromOccurrences(row.htmlBody, rollbackRec.occurrences, 'forward');
                if (sha256String(targetHtml) !== entry.targetHtmlSha256) {
                    throw new Error(`Reconstructed target HTML sha256 mismatch for emailId=${entry.emailId}`);
                }

                const existingDbRefs = await EmailInlineImageRef.findAll({
                    where: { emailId: entry.emailId },
                    transaction,
                    raw: true,
                });
                const existingByRefId = new Map(
                    existingDbRefs.map((r) => [String(r.refId).toLowerCase(), r])
                );
                const existingBySha = new Map(
                    existingDbRefs.map((r) => [String(r.sha256).trim().toLowerCase(), r])
                );

                const refsToInsert = [];
                for (const ref of entry.refs) {
                    const normRefId = String(ref.refId).toLowerCase();
                    const normSha = String(ref.sha256).trim().toLowerCase();
                    const matchById = existingByRefId.get(normRefId);
                    const matchBySha = existingBySha.get(normSha);
                    if (matchById || matchBySha) {
                        const existing = matchById || matchBySha;
                        if (
                            String(existing.refId).toLowerCase() !== normRefId
                            || String(existing.sha256).trim().toLowerCase() !== normSha
                            || existing.ext !== ref.ext
                            || Number(existing.sizeBytes) !== Number(ref.sizeBytes)
                        ) {
                            throw new Error(
                                `Ref conflict while applying emailId=${entry.emailId}: expected refId=${ref.refId} sha256=${normSha}, found existing refId=${existing.refId} sha256=${existing.sha256}`
                            );
                        }
                        continue;
                    }
                    refsToInsert.push({
                        refId: ref.refId,
                        emailId: entry.emailId,
                        storageVersion: ref.storageVersion || 1,
                        sha256: normSha,
                        mimeType: ref.mimeType,
                        ext: ref.ext,
                        sizeBytes: ref.sizeBytes,
                        width: ref.width ?? null,
                        height: ref.height ?? null,
                    });
                }

                if (sha256String(reconstructHtmlFromOccurrences(targetHtml,rollbackRec.occurrences,'rollback')) !== entry.originalHtmlSha256) throw Error('INLINE_RESTORE_MISMATCH');
                const inserted=await history.append(sequelize,transaction,{kind:'inline',batch:cleanBatchId,email:entry.emailId,source:row.htmlBody,content:targetHtml});
                if (refsToInsert.length > 0) {
                    await EmailInlineImageRef.bulkCreate(refsToInsert, { transaction });
                }

                // In-transaction consistency check: every ref in entry.refs and targetHtml
                // must exist in EmailInlineImageRefs for entry.emailId with exact metadata.
                const persistedRefs = await EmailInlineImageRef.findAll({
                    where: { emailId: entry.emailId },
                    transaction,
                    raw: true,
                });
                const persistedByRefId = new Map(
                    persistedRefs.map((r) => [String(r.refId).toLowerCase(), r])
                );
                for (const expectedRef of entry.refs) {
                    const actual = persistedByRefId.get(String(expectedRef.refId).toLowerCase());
                    if (
                        !actual
                        || String(actual.sha256).trim().toLowerCase() !== String(expectedRef.sha256).trim().toLowerCase()
                        || actual.ext !== expectedRef.ext
                        || Number(actual.sizeBytes) !== Number(expectedRef.sizeBytes)
                    ) {
                        throw new Error(
                            `Post-apply ref consistency failure for emailId=${entry.emailId}: refId=${expectedRef.refId}`
                        );
                    }
                }
                for (const htmlRefId of extractReferencedMailInlineRefIds(targetHtml)) {
                    if (!persistedByRefId.has(String(htmlRefId).toLowerCase())) {
                        throw new Error(
                            `Post-apply HTML dangling refId=${htmlRefId} for emailId=${entry.emailId}`
                        );
                    }
                }

                if (inserted) stats.applied += 1; else stats.alreadyApplied += 1;
                stats.details.push({ emailId: entry.emailId, status: 'APPLIED' });
            });
        }

        locks.assertHeld();
        await history.activate(sequelize,'inline',cleanBatchId,true);
        const report = {
            schema: 'mailflow-inline-batch-activate/v2',
            batchId: cleanBatchId,
            manifestSha256: seal.manifestSha256,
            offsiteBackupDate: offsiteReceipt.backupDate,
            appliedAt: new Date().toISOString(),
            applied: stats.applied,
            alreadyApplied: stats.alreadyApplied,
            skippedDrift: stats.skippedDrift,
            failed: stats.failed,
        };
        atomicWriteFile(path.join(batchDir, 'activate-'+crypto.randomUUID()+'.json'), JSON.stringify(report, null, 2) + '\n', 0o600);
        return {mode:'activate', ...report};
    } finally {
        await locks.release();
    }
}

async function deactivateProjection({sequelize,batchId,batchRoot,rollbackKeyFile}) {
    const id=validateBatchId(batchId);
    const {manifest}=loadAndVerifyBatchFiles(path.join(batchRoot,id),id,getDbIdentity(sequelize),rollbackKeyFile);
    if (manifest.schema!==BATCH_MANIFEST_SCHEMA) throw Error('HISTORY_PROTECTED');
    const lock=await acquireMigrationLocks(sequelize,batchRoot);
    try {
        lock.assertHeld();
        await history.activate(sequelize,'inline',id,false);
        return {mode:'deactivate',batchId:id,rolledBack:manifest.entries.length};
    } finally {await lock.release();}
}

async function runAudit({ sequelize, uploadsRoot, afterId = 0, limit = null }) {
    const pageSize = 500;
    const verifiedObjectsCache = new Map();
    const missingFiles = [];
    const corruptFiles = [];
    const refsByEmailId = new Map();
    let checkedRefs = 0;

    // 1. Paginate across ALL EmailInlineImageRefs rows (or up to explicit limit)
    let refCursorEmailId = afterId;
    while (limit === null || checkedRefs < limit) {
        const batchLimit = limit === null ? pageSize : Math.min(pageSize, limit - checkedRefs);
        const page = await sequelize.query(
            `SELECT "refId", "emailId", "storageVersion", "sha256", "ext", "sizeBytes"
             FROM "EmailInlineImageRefs"
             WHERE "emailId" > :afterId
             ORDER BY "emailId" ASC, "refId" ASC
             LIMIT :limit`,
            {
                replacements: { afterId: refCursorEmailId, limit: batchLimit },
                type: QueryTypes.SELECT,
            }
        );
        if (!page || page.length === 0) break;

        for (const ref of page) {
            checkedRefs += 1;
            const cleanSha = String(ref.sha256 || '').trim().toLowerCase();
            const key = `${cleanSha}:${ref.ext}:${ref.sizeBytes}`;
            if (!refsByEmailId.has(ref.emailId)) refsByEmailId.set(ref.emailId, new Set());
            refsByEmailId.get(ref.emailId).add(String(ref.refId).toLowerCase());

            if (!verifiedObjectsCache.has(key)) {
                try {
                    await statVerifiedObject({
                        sha256: cleanSha,
                        ext: ref.ext,
                        expectedSizeBytes: Number(ref.sizeBytes),
                        uploadsRoot,
                        verifyHash: true,
                    });
                    verifiedObjectsCache.set(key, 'ok');
                } catch (err) {
                    verifiedObjectsCache.set(key, err?.code === 'ENOENT' ? 'missing' : 'corrupt');
                    if (err?.code === 'ENOENT') {
                        missingFiles.push({ refId: ref.refId, emailId: ref.emailId, sha256: cleanSha, ext: ref.ext });
                    } else {
                        corruptFiles.push({ refId: ref.refId, emailId: ref.emailId, sha256: cleanSha, error: err.message });
                    }
                }
            }
        }

        const lastEmailId = Number(page[page.length - 1].emailId);
        // Fetch any remaining refs belonging to lastEmailId if page split mid-email
        if (page.length === batchLimit && limit === null) {
            const remainder = await sequelize.query(
                `SELECT "refId", "emailId", "storageVersion", "sha256", "ext", "sizeBytes"
                 FROM "EmailInlineImageRefs"
                 WHERE "emailId" = :emailId
                 ORDER BY "refId" ASC`,
                {
                    replacements: { emailId: lastEmailId },
                    type: QueryTypes.SELECT,
                }
            );
            const seenSet = refsByEmailId.get(lastEmailId) || new Set();
            for (const ref of remainder || []) {
                const lowerRef = String(ref.refId).toLowerCase();
                if (seenSet.has(lowerRef)) continue;
                checkedRefs += 1;
                seenSet.add(lowerRef);
                refsByEmailId.set(lastEmailId, seenSet);
                const cleanSha = String(ref.sha256 || '').trim().toLowerCase();
                const key = `${cleanSha}:${ref.ext}:${ref.sizeBytes}`;
                if (!verifiedObjectsCache.has(key)) {
                    try {
                        await statVerifiedObject({
                            sha256: cleanSha,
                            ext: ref.ext,
                            expectedSizeBytes: Number(ref.sizeBytes),
                            uploadsRoot,
                            verifyHash: true,
                        });
                        verifiedObjectsCache.set(key, 'ok');
                    } catch (err) {
                        verifiedObjectsCache.set(key, err?.code === 'ENOENT' ? 'missing' : 'corrupt');
                        if (err?.code === 'ENOENT') {
                            missingFiles.push({ refId: ref.refId, emailId: ref.emailId, sha256: cleanSha, ext: ref.ext });
                        } else {
                            corruptFiles.push({ refId: ref.refId, emailId: ref.emailId, sha256: cleanSha, error: err.message });
                        }
                    }
                }
            }
        }

        if (lastEmailId <= refCursorEmailId || page.length < batchLimit) break;
        refCursorEmailId = lastEmailId;
    }

    // 2. Paginate across ALL migrated Emails containing /api/uploads/mail-inline/
    const danglingHtmlRefs = [];
    let checkedMigratedEmails = 0;
    let emailCursorId = afterId;
    while (limit === null || checkedMigratedEmails < limit) {
        const batchLimit = limit === null ? 200 : Math.min(200, limit - checkedMigratedEmails);
        const migratedEmails = await sequelize.query(
            `SELECT "id", "htmlBody"
             FROM "Emails"
             WHERE "id" > :afterId
               AND "htmlBody" IS NOT NULL
               AND position('/api/uploads/mail-inline/' in "htmlBody") > 0
             ORDER BY "id" ASC
             LIMIT :limit`,
            {
                replacements: { afterId: emailCursorId, limit: batchLimit },
                type: QueryTypes.SELECT,
            }
        );
        if (!migratedEmails || migratedEmails.length === 0) break;

        for (const row of migratedEmails) {
            checkedMigratedEmails += 1;
            const htmlRefIds = extractReferencedMailInlineRefIds(row.htmlBody);
            const ownedRefIds = refsByEmailId.get(row.id) || new Set();
            for (const refId of htmlRefIds) {
                if (!ownedRefIds.has(refId)) {
                    danglingHtmlRefs.push({ emailId: row.id, refId });
                }
            }
        }

        const lastId = Number(migratedEmails[migratedEmails.length - 1].id);
        if (lastId <= emailCursorId || migratedEmails.length < batchLimit) break;
        emailCursorId = lastId;
    }

    const ok = missingFiles.length === 0 && corruptFiles.length === 0 && danglingHtmlRefs.length === 0;
    return {
        mode: 'audit',
        ok,
        checkedRefs,
        checkedUniqueObjects: verifiedObjectsCache.size,
        checkedMigratedEmails,
        missingFilesCount: missingFiles.length,
        corruptFilesCount: corruptFiles.length,
        danglingHtmlRefsCount: danglingHtmlRefs.length,
        missingFiles: missingFiles.slice(0, 20),
        corruptFiles: corruptFiles.slice(0, 20),
        danglingHtmlRefs: danglingHtmlRefs.slice(0, 20),
    };
}

function parseCliArgs(argv) {
    const parsed = {
        mode: null,
        batchId: null,
        batchRoot: process.env.MAIL_INLINE_BATCH_ROOT || path.resolve(__dirname, '../../backups/inline-migration-batches'),
        uploadsRoot: getUploadsRoot(),
        mirrorUploadsRoot: process.env.MAIL_INLINE_MIRROR_UPLOADS_ROOT || null,
        offsiteReceiptPath: null,
        offsiteManifestPath: null,
        rollbackKeyFile: process.env.MAIL_INLINE_ROLLBACK_KEY_FILE || null,
        afterId: 0,
        limit: 20,
        limitExplicit: false,
        maxBatchBytes: DEFAULT_SCAN_MAX_BYTES,
    };

    const allowedModes = new Set(['--dry-run', '--prepare', '--verify', '--apply', '--activate', '--deactivate', '--audit', '--rollback']);
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (allowedModes.has(arg)) {
            if (parsed.mode) throw new Error(`Duplicate mode argument: ${arg}`);
            parsed.mode = arg.slice(2);
            continue;
        }
        const [flag, inlineVal] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, null];
        const nextVal = () => {
            if (inlineVal !== null) return inlineVal;
            if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
            i += 1;
            return argv[i];
        };
        if (flag === '--batch-id') parsed.batchId = nextVal();
        else if (flag === '--batch-root') parsed.batchRoot = path.resolve(nextVal());
        else if (flag === '--uploads-root') parsed.uploadsRoot = path.resolve(nextVal());
        else if (flag === '--mirror-uploads-root') parsed.mirrorUploadsRoot = path.resolve(nextVal());
        else if (flag === '--offsite-receipt') parsed.offsiteReceiptPath = path.resolve(nextVal());
        else if (flag === '--offsite-manifest') parsed.offsiteManifestPath = path.resolve(nextVal());
        else if (flag === '--rollback-key-file') parsed.rollbackKeyFile = path.resolve(nextVal());
        else if (flag === '--after-id') parsed.afterId = Math.max(0, Number.parseInt(nextVal(), 10) || 0);
        else if (flag === '--limit') {
            parsed.limit = Math.max(1, Number.parseInt(nextVal(), 10) || 20);
            parsed.limitExplicit = true;
        }
        else if (flag === '--max-batch-bytes') parsed.maxBatchBytes = Math.max(1024 * 1024, Number.parseInt(nextVal(), 10) || DEFAULT_SCAN_MAX_BYTES);
        else throw new Error(`Unknown or disallowed option: ${arg}`);
    }

    if (!parsed.mode) {
        throw new Error('Mode required: --dry-run | --prepare | --verify | --apply | --audit | --rollback');
    }
    return parsed;
}

async function main() {
    const opts = parseCliArgs(process.argv.slice(2));
    if (['apply','rollback'].includes(opts.mode) || (['prepare','activate'].includes(opts.mode) && process.env.MAIL_INLINE_HISTORY_ENABLED!=='true')) throw Error('HISTORY_PROTECTED');
    const { sequelize, EmailInlineImageRef } = models;
    await sequelize.authenticate();

    try {
        let result;
        if (opts.mode === 'dry-run') {
            result = await runDryRun({ sequelize, ...opts });
        } else if (opts.mode === 'prepare') {
            result = await runPrepare({ sequelize, EmailInlineImageRef, ...opts });
        } else if (opts.mode === 'verify') {
            result = await runVerify({ sequelize, ...opts });
        } else if (opts.mode==='activate') {
            result=await activateProjection({sequelize,EmailInlineImageRef,...opts});
        } else if (opts.mode==='deactivate') {
            result=await deactivateProjection({sequelize,...opts});
        } else if (opts.mode === 'apply') {
            result = await runApply({ sequelize, EmailInlineImageRef, ...opts });
        } else if (opts.mode === 'rollback') {
            result = await runRollback({ sequelize, EmailInlineImageRef, ...opts });
        } else if (opts.mode === 'audit') {
            result = await runAudit({
                sequelize,
                uploadsRoot: opts.uploadsRoot,
                afterId: opts.afterId,
                limit: opts.limitExplicit ? opts.limit : null,
            });
            if (!result.ok) {
                process.stdout.write(JSON.stringify(result, null, 2) + '\n');
                process.exitCode = 2;
                return;
            }
        }
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } finally {
        await models.sourceMutationSequelize?.close?.().catch(() => {});
        await sequelize.close().catch(() => {});
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error('[migrate-inline-images] ERROR:', err.message);
        process.exit(1);
    });
}

module.exports = {
    BATCH_MANIFEST_SCHEMA,
    OFFSITE_RECEIPT_SCHEMA,
    sha256String,
    loadRollbackKey,
    encryptRollbackPayload,
    decryptRollbackPayload,
    reconstructHtmlFromOccurrences,
    parseCliArgs,
    runDryRun,
    runPrepare,
    runVerify,
    runApply,
    runRollback,
    activateProjection,
    deactivateProjection,
    runAudit,
};
