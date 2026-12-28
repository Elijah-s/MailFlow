'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const staging = require('../services/imapAttachmentStaging');

function acquireCleanupLock() {
    return Promise.resolve({
        acquired: true,
        release: async () => {},
    });
}

function fixture(t, content = Buffer.from('staged attachment')) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-attachment-staging-'));
    const uploadsDir = path.join(root, 'uploads');
    const manifestDir = path.join(root, 'runtime', 'imap-attachment-staging');
    fs.mkdirSync(uploadsDir, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const storedPath = '/api/uploads/staged-file.bin';
    const filePath = path.join(uploadsDir, 'staged-file.bin');
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    return { root, uploadsDir, manifestDir, storedPath, filePath, content, sha256 };
}

test('stored attachment paths must use the exact canonical uploads form', t => {
    const data = fixture(t);
    assert.equal(staging.resolveStoredPath(data.storedPath, data.uploadsDir), data.filePath);

    for (const unsafePath of [
        '/api/uploads/%2e%2e%2fstaged-file.bin',
        '/api/uploads/staged-file.bin?download=1',
        '/api/uploads/staged-file.bin#fragment',
        '/api/uploads/%73taged-file.bin',
        '/uploads/staged-file.bin',
    ]) {
        assert.equal(staging.resolveStoredPath(unsafePath, data.uploadsDir), null);
    }
});

test('manifest exists before file creation and makes a failed unlink retryable', async t => {
    const data = fixture(t);
    const created = await staging.createManifest([{
        storedPath: data.storedPath,
        size: data.content.length,
        sha256: data.sha256,
    }], {
        manifestDir: data.manifestDir,
        uploadsDir: data.uploadsDir,
    });

    assert.equal(fs.existsSync(created.manifestPath), true);
    assert.equal(fs.existsSync(data.filePath), false);
    fs.writeFileSync(data.filePath, data.content);
    await staging.markManifestState(created.manifestPath, 'unowned', { uploadsDir: data.uploadsDir });

    const first = await staging.cleanupManifest(created.manifestPath, {
        createdPaths:new Set([data.storedPath]),
        uploadsDir: data.uploadsDir,
        staleAfterMs: 0,
        isReferenced: async () => false,
        acquireCleanupLock,
        unlinkFile: async () => {
            const error = new Error('busy');
            error.code = 'EBUSY';
            throw error;
        },
    });
    assert.deepEqual(first, {
        removed: 0,
        retained: 0,
        failed: 1,
        skipped: false,
        manifestPending: true,
    });
    assert.equal(fs.existsSync(created.manifestPath), true);
    assert.equal(fs.existsSync(data.filePath), true);

    const retried = await staging.cleanupManifest(created.manifestPath, {
        createdPaths:new Set([data.storedPath]),
        uploadsDir: data.uploadsDir,
        staleAfterMs: 0,
        isReferenced: async () => false,
        acquireCleanupLock,
    });
    assert.equal(retried.removed, 1);
    assert.equal(retried.failed, 0);
    assert.equal(fs.existsSync(created.manifestPath), false);
    assert.equal(fs.existsSync(data.filePath), false);
});

test('cleanup retains a database-referenced file and resolves its manifest', async t => {
    const data = fixture(t);
    const created = await staging.createManifest([{
        storedPath: data.storedPath,
        size: data.content.length,
        sha256: data.sha256,
    }], {
        manifestDir: data.manifestDir,
        uploadsDir: data.uploadsDir,
    });
    fs.writeFileSync(data.filePath, data.content);
    await staging.markManifestState(created.manifestPath, 'owned', { uploadsDir: data.uploadsDir });

    const result = await staging.cleanupManifest(created.manifestPath, {
        uploadsDir: data.uploadsDir,
        staleAfterMs: 0,
        isReferenced: async storedPath => storedPath === data.storedPath,
        acquireCleanupLock,
    });
    assert.equal(result.retained, 1);
    assert.equal(result.failed, 0);
    assert.equal(fs.existsSync(data.filePath), true);
    assert.equal(fs.existsSync(created.manifestPath), false);
});

test('stale cleanup preserves pending attachments when ownership cannot be proven', async t => {
    const stale = fixture(t);
    const staleCreated = await staging.createManifest([{
        storedPath: stale.storedPath,
        size: stale.content.length,
        sha256: stale.sha256,
    }], {
        manifestDir: stale.manifestDir,
        uploadsDir: stale.uploadsDir,
        now: 0,
    });
    fs.writeFileSync(stale.filePath, stale.content);

    const summary = await staging.cleanupStaleManifests({
        manifestDir: stale.manifestDir,
        uploadsDir: stale.uploadsDir,
        staleAfterMs: 1,
        now: 10_000,
        isReferenced: async () => false,
        acquireCleanupLock,
    });
    assert.deepEqual(summary, { scanned: 1, removed: 0, retained: 1, failed: 0 });
    assert.equal(fs.existsSync(staleCreated.manifestPath), true);
    assert.deepEqual(fs.readFileSync(stale.filePath),stale.content);

    const uncertain = fixture(t, Buffer.from('expected bytes'));
    const uncertainCreated = await staging.createManifest([{
        storedPath: uncertain.storedPath,
        size: uncertain.content.length,
        sha256: uncertain.sha256,
    }], {
        manifestDir: uncertain.manifestDir,
        uploadsDir: uncertain.uploadsDir,
        now: 0,
    });
    fs.writeFileSync(uncertain.filePath, Buffer.from('changed! bytes'));
    const retained = await staging.cleanupManifest(uncertainCreated.manifestPath, {
        uploadsDir: uncertain.uploadsDir,
        staleAfterMs: 0,
        isReferenced: async () => false,
        acquireCleanupLock,
    });
    assert.equal(retained.retained, 1);
    assert.equal(fs.existsSync(uncertain.filePath), true);
    assert.equal(fs.existsSync(uncertainCreated.manifestPath), true);
});

test('fresh pending manifests are not touched by the background cleanup', async t => {
    const data = fixture(t);
    const created = await staging.createManifest([{
        storedPath: data.storedPath,
        size: data.content.length,
        sha256: data.sha256,
    }], {
        manifestDir: data.manifestDir,
        uploadsDir: data.uploadsDir,
        now: 10_000,
    });
    fs.writeFileSync(data.filePath, data.content);

    const result = await staging.cleanupManifest(created.manifestPath, {
        uploadsDir: data.uploadsDir,
        staleAfterMs: 60_000,
        now: 20_000,
        isReferenced: async () => false,
        acquireCleanupLock,
    });
    assert.equal(result.skipped, true);
    assert.equal(fs.existsSync(data.filePath), true);
    assert.equal(fs.existsSync(created.manifestPath), true);
});

test('busy cleanup lock prevents reference checks and file deletion', async t => {
    const data = fixture(t);
    const created = await staging.createManifest([{
        storedPath: data.storedPath,
        size: data.content.length,
        sha256: data.sha256,
    }], {
        manifestDir: data.manifestDir,
        uploadsDir: data.uploadsDir,
        now: 0,
    });
    fs.writeFileSync(data.filePath, data.content);

    let referenceChecks = 0;
    let unlinkCalls = 0;
    const result = await staging.cleanupManifest(created.manifestPath, {
        uploadsDir: data.uploadsDir,
        staleAfterMs: 0,
        now: 10_000,
        acquireCleanupLock: async manifestId => {
            assert.equal(manifestId, created.manifest.id);
            return { acquired: false, release: async () => {} };
        },
        isReferenced: async () => {
            referenceChecks += 1;
            return false;
        },
        unlinkFile: async () => {
            unlinkCalls += 1;
        },
    });

    assert.deepEqual(result, {
        removed: 0,
        retained: 0,
        failed: 0,
        skipped: true,
        manifestPending: true,
    });
    assert.equal(referenceChecks, 0);
    assert.equal(unlinkCalls, 0);
    assert.equal(fs.existsSync(data.filePath), true);
    assert.equal(fs.existsSync(created.manifestPath), true);
});
