'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MANIFEST_SCHEMA = 'mailflow-imap-attachment-staging/v1';
const DEFAULT_MANIFEST_DIR = path.join((process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_CONFIG) || path.join(__dirname, '../runtime-config'), 'imap-attachment-staging');
const DEFAULT_UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
const DEFAULT_STALE_AFTER_MS = 60 * 60 * 1000;
const MANIFEST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function createManifestId() {
    return crypto.randomUUID();
}

function normalizeManifestId(value) {
    const id = String(value || '').toLowerCase();
    if (!MANIFEST_ID_PATTERN.test(id)) throw new Error('INVALID_IMAP_ATTACHMENT_STAGING_ID');
    return id;
}

function getManifestLockName(id) {
    return `mailflow:imap-attachment-staging:${normalizeManifestId(id)}`;
}

function resolveStoredPath(storedPath, uploadsDir = DEFAULT_UPLOADS_DIR) {
    const raw = String(storedPath || '');
    const prefix = '/api/uploads/';
    if (!raw.startsWith(prefix) || raw.includes('?') || raw.includes('#')) return null;

    let filename;
    try {
        filename = decodeURIComponent(raw.slice(prefix.length));
    } catch {
        return null;
    }
    if (!filename || filename.includes('\0') || filename.includes('/') || filename.includes('\\')) return null;
    if (path.basename(filename) !== filename || filename === '.' || filename === '..') return null;
    if (raw !== `${prefix}${filename}`) return null;

    const root = path.resolve(uploadsDir);
    const filePath = path.resolve(root, filename);
    return path.dirname(filePath) === root ? filePath : null;
}

function normalizeEntry(entry, uploadsDir) {
    const storedPath = String(entry?.storedPath || '');
    const filePath = resolveStoredPath(storedPath, uploadsDir);
    const size = Number(entry?.size);
    const sha256 = String(entry?.sha256 || '').toLowerCase();
    if (!filePath || !Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error('INVALID_IMAP_ATTACHMENT_STAGING_ENTRY');
    }
    return { storedPath, size, sha256 };
}

async function writeManifest(manifestPath, manifest) {
    const directory = path.dirname(manifestPath);
    await fs.promises.mkdir(directory, { recursive: true });
    const temporaryPath = path.join(
        directory,
        `.${path.basename(manifestPath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
        await fs.promises.writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
        });
        await fs.promises.rename(temporaryPath, manifestPath);
    } catch (error) {
        try {
            await fs.promises.unlink(temporaryPath);
        } catch (cleanupError) {
            if (cleanupError?.code !== 'ENOENT') {
                console.error('[IMAP Attachment Staging] Temporary manifest cleanup failed');
            }
        }
        throw error;
    }
}

async function createManifest(entries, options = {}) {
    const manifestDir = options.manifestDir || DEFAULT_MANIFEST_DIR;
    const uploadsDir = options.uploadsDir || DEFAULT_UPLOADS_DIR;
    const id = normalizeManifestId(options.id || createManifestId());
    const now = new Date(options.now ?? Date.now()).toISOString();
    const manifestPath = path.join(manifestDir, `${id}.json`);
    const manifest = {
        schema: MANIFEST_SCHEMA,
        id,
        state: 'pending',
        createdAt: now,
        updatedAt: now,
        attempts: 0,
        entries: entries.map(entry => normalizeEntry(entry, uploadsDir)),
    };
    if (manifest.entries.length === 0) throw new Error('EMPTY_IMAP_ATTACHMENT_STAGING_MANIFEST');
    await writeManifest(manifestPath, manifest);
    return { manifestPath, manifest };
}

async function readManifest(manifestPath, options = {}) {
    const uploadsDir = options.uploadsDir || DEFAULT_UPLOADS_DIR;
    const parsed = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
    if (
        parsed?.schema !== MANIFEST_SCHEMA
        || typeof parsed.id !== 'string'
        || !['pending', 'unowned', 'owned'].includes(parsed.state)
        || !Array.isArray(parsed.entries)
        || parsed.entries.length === 0
    ) {
        throw new Error('INVALID_IMAP_ATTACHMENT_STAGING_MANIFEST');
    }
    const id = normalizeManifestId(parsed.id);
    if (path.basename(manifestPath) !== `${id}.json`) {
        throw new Error('INVALID_IMAP_ATTACHMENT_STAGING_MANIFEST_PATH');
    }
    return {
        ...parsed,
        id,
        entries: parsed.entries.map(entry => normalizeEntry(entry, uploadsDir)),
    };
}

async function markManifestState(manifestPath, state, options = {}) {
    if (!['unowned', 'owned'].includes(state)) throw new Error('INVALID_IMAP_ATTACHMENT_STAGING_STATE');
    const manifest = await readManifest(manifestPath, options);
    const next = {
        ...manifest,
        state,
        updatedAt: new Date(options.now ?? Date.now()).toISOString(),
    };
    await writeManifest(manifestPath, next);
    return next;
}

async function removeManifest(manifestPath) {
    try {
        await fs.promises.unlink(manifestPath);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') return true;
        throw error;
    }
}

const {fileDigest:hashRegularFile} = require('./imapSync/attachmentIO');

async function cleanupManifestEntries(manifestPath, manifest, options) {
    const { uploadsDir, now, isReferenced, unlinkFile } = options;
    let removed = 0;
    let retained = 0;
    let failed = 0;
    for (const entry of manifest.entries) {
        if (manifest.state !== 'unowned' || !options.createdPaths?.has(entry.storedPath)) {
            retained++;
            continue;
        }
        const filePath = resolveStoredPath(entry.storedPath, uploadsDir);
        if (!filePath) {
            failed += 1;
            continue;
        }

        let file;
        try {
            file = await hashRegularFile(filePath);
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            failed += 1;
            continue;
        }
        if (file.stat.size !== entry.size || file.sha256 !== entry.sha256) {
            failed += 1;
            continue;
        }

        let referenced;
        try {
            referenced = await isReferenced(entry.storedPath);
        } catch {
            failed += 1;
            continue;
        }
        if (referenced) {
            retained += 1;
            continue;
        }

        try {
            // UUID paths are private to this manifest. The DB check is deliberately
            // the final operation before unlink so an uncertain owner is retained.
            if (await isReferenced(entry.storedPath)) {
                retained += 1;
                continue;
            }
            await unlinkFile(filePath);
            removed += 1;
        } catch (error) {
            if (error?.code !== 'ENOENT') failed += 1;
        }
    }

    if (manifest.state !== 'owned' && !options.createdPaths) return { removed, retained, failed, skipped:true, manifestPending:true };
    if (failed === 0) {
        try {
            await removeManifest(manifestPath);
        } catch {
            failed += 1;
        }
    } else {
        try {
            await writeManifest(manifestPath, {
                ...manifest,
                state: manifest.state === 'owned' ? 'owned' : 'unowned',
                attempts: Number(manifest.attempts || 0) + 1,
                updatedAt: new Date(now).toISOString(),
            });
        } catch {
            // The previous valid manifest remains the source of truth.
        }
    }

    return {
        removed,
        retained,
        failed,
        skipped: false,
        manifestPending: failed > 0,
    };
}

async function cleanupManifest(manifestPath, options = {}) {
    const uploadsDir = options.uploadsDir || DEFAULT_UPLOADS_DIR;
    const now = Number(options.now ?? Date.now());
    const staleAfterMs = Number(options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS);
    const isReferenced = options.isReferenced;
    const unlinkFile = options.unlinkFile || (filePath => fs.promises.unlink(filePath));
    const acquireCleanupLock = options.acquireCleanupLock;
    if (typeof isReferenced !== 'function') throw new Error('ATTACHMENT_REFERENCE_CHECK_REQUIRED');
    if (typeof acquireCleanupLock !== 'function') throw new Error('ATTACHMENT_CLEANUP_LOCK_REQUIRED');

    let manifest;
    try {
        manifest = await readManifest(manifestPath, { uploadsDir });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return { removed: 0, retained: 0, failed: 0, skipped: false, manifestPending: false };
        }
        return { removed: 0, retained: 0, failed: 1, skipped: false, manifestPending: true };
    }

    const createdAt = Date.parse(manifest.createdAt);
    if (
        manifest.state === 'pending'
        && staleAfterMs > 0
        && Number.isFinite(createdAt)
        && now - createdAt < staleAfterMs
    ) {
        return { removed: 0, retained: 0, failed: 0, skipped: true, manifestPending: true };
    }

    let cleanupLock;
    try {
        cleanupLock = await acquireCleanupLock(manifest.id);
    } catch {
        return { removed: 0, retained: 0, failed: 1, skipped: false, manifestPending: true };
    }
    if (!cleanupLock?.acquired) {
        return { removed: 0, retained: 0, failed: 0, skipped: true, manifestPending: true };
    }
    if (typeof cleanupLock.release !== 'function') {
        throw new Error('INVALID_ATTACHMENT_CLEANUP_LOCK');
    }

    try {
        const latest = await readManifest(manifestPath,{uploadsDir});
        return await cleanupManifestEntries(manifestPath, latest, {
            createdPaths: options.createdPaths,
            uploadsDir,
            now,
            isReferenced,
            unlinkFile,
        });
    } finally {
        await cleanupLock.release();
    }
}

async function cleanupStaleManifests(options = {}) {
    const manifestDir = options.manifestDir || DEFAULT_MANIFEST_DIR;
    let names;
    try {
        names = await fs.promises.readdir(manifestDir);
    } catch (error) {
        if (error?.code === 'ENOENT') return { scanned: 0, removed: 0, retained: 0, failed: 0 };
        throw error;
    }

    const manifestNames = names
        .filter(name => /^[a-f0-9-]+\.json$/.test(name))
        .sort()
        .slice(0, Number(options.limit || 100));
    const summary = { scanned: manifestNames.length, removed: 0, retained: 0, failed: 0 };
    for (const name of manifestNames) {
        const result = await cleanupManifest(path.join(manifestDir, name), options);
        summary.removed += result.removed;
        summary.retained += result.retained;
        summary.failed += result.failed;
    }
    return summary;
}

module.exports = {
    MANIFEST_SCHEMA,
    DEFAULT_MANIFEST_DIR,
    DEFAULT_UPLOADS_DIR,
    DEFAULT_STALE_AFTER_MS,
    createManifestId,
    getManifestLockName,
    resolveStoredPath,
    createManifest,
    readManifest,
    markManifestState,
    removeManifest,
    cleanupManifest,
    cleanupStaleManifests,
};
