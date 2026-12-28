'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

const {
    sha256String,
    runDryRun,
    runPrepare,
    runVerify,
    activateProjection: runApply,
    deactivateProjection: runRollback,
    runAudit,
} = require('../scripts/migrate-inline-images');
process.env.MAIL_INLINE_HISTORY_ENABLED = 'true';
const {
    writeImmutableObject,
    openVerifiedObjectFd,
} = require('../services/mailInlineImageStore');

async function makePng(r, g, b) {
    return sharp({
        create: { width: 12, height: 10, channels: 4, background: { r, g, b, alpha: 1 } },
    }).png().toBuffer();
}

async function makeJpg(r, g, b) {
    return sharp({
        create: { width: 14, height: 10, channels: 3, background: { r, g, b } },
    }).jpeg().toBuffer();
}

function mirrorUploadsLocal(liveUploads, mirrorUploadsDir) {
    fs.cpSync(liveUploads, mirrorUploadsDir, { recursive: true, force: true });
}

function createInMemoryMigrationDb(initialEmails) {
    const emails = new Map(initialEmails.map((e) => [e.id, { ...e }]));
    const copies = new Map();
    const refs = new Map();
    let advisoryHeld = false;

    const EmailInlineImageRef = {
        async findAll({ where }) {
            const out = [];
            for (const row of refs.values()) {
                if (where?.emailId === undefined || row.emailId === where.emailId) {
                    out.push({ ...row });
                }
            }
            return out;
        },
        async bulkCreate(rows) {
            for (const row of rows) {
                const duplicateEmailSha = [...refs.values()].some(
                    (existing) => existing.emailId === row.emailId && existing.sha256 === row.sha256,
                );
                if (!duplicateEmailSha && !refs.has(row.refId)) {
                    refs.set(row.refId, { ...row });
                }
            }
        },
        async destroy({ where }) {
            const ids = Array.isArray(where.refId) ? new Set(where.refId) : null;
            for (const [key, row] of refs.entries()) {
                if (row.emailId === where.emailId && (!ids || ids.has(key))) {
                    refs.delete(key);
                }
            }
        },
    };

    const sequelize = {
        config: { database: 'mailflow_test', host: '127.0.0.1' },
        async transaction(fn) {
            return fn({ id: 'tx' });
        },
        async query(sql, { replacements = {}, bind = [] } = {}) {
            if (sql.includes('INSERT INTO mail_history_events')) return [[]];
            if (sql.includes('INSERT INTO mail_history(')) {
                if (copies.has(bind[2])) return [[]];
                copies.set(bind[2], JSON.parse(bind[5]));
                return [[{}]];
            }
            if (sql.includes('SELECT email FROM mail_history')) return [[{}]];
            if (sql.includes('pg_try_advisory_lock')) {
                if (advisoryHeld) return [{ locked: false }];
                advisoryHeld = true;
                return [{ locked: true }];
            }
            if (sql.includes('pg_advisory_unlock')) {
                advisoryHeld = false;
                return [{ pg_advisory_unlock: true }];
            }
            if (sql.includes('octet_length("htmlBody")')) {
                return [...emails.values()]
                    .filter((e) => e.id > replacements.afterId && e.htmlBody && e.htmlBody.toLowerCase().includes('data:image/'))
                    .sort((a, b) => a.id - b.id)
                    .slice(0, replacements.limit)
                    .map((e) => ({ id: e.id, htmlBytes: Buffer.byteLength(e.htmlBody, 'utf8') }));
            }
            if (sql.includes('WHERE "id" IN (:ids)')) {
                return replacements.ids.map((id) => ({ id, htmlBody: emails.get(id)?.htmlBody || null }));
            }
            if (sql.includes('FOR UPDATE')) {
                const row = emails.get(replacements.id);
                return row ? [{ id: row.id, htmlBody: row.htmlBody }] : [];
            }
            if (sql.startsWith('UPDATE "Emails" SET "htmlBody"')) {
                const row = emails.get(replacements.id);
                if (row) row.htmlBody = replacements.htmlBody;
                return [];
            }
            if (sql.includes('FROM "EmailInlineImageRefs"')) {
                return [...refs.values()]
                    .filter((r) => r.emailId > (replacements.afterId || 0))
                    .sort((a, b) => a.emailId - b.emailId)
                    .slice(0, replacements.limit || 5000);
            }
            if (sql.includes("position('/api/uploads/mail-inline/'")) {
                return [...emails.values()]
                    .filter((e) => e.id > (replacements.afterId || 0) && e.htmlBody && e.htmlBody.includes('/api/uploads/mail-inline/'))
                    .sort((a, b) => a.id - b.id)
                    .slice(0, replacements.limit || 5000)
                    .map((e) => ({ id: e.id, htmlBody: e.htmlBody }));
            }
            throw new Error(`Unhandled SQL in test fake: ${sql}`);
        },
    };

    return { sequelize, EmailInlineImageRef, emails, refs, copies };
}

test('inline-image migration full lifecycle: dry-run -> prepare -> verify -> apply -> ALREADY_APPLIED -> audit -> rollback', async (t) => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-migrate-test-')));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const liveUploads = path.join(tmpDir, 'server/uploads');
    const mirrorUploadsDir = path.join(tmpDir, 'backups/uploads');
    const batchRoot = path.join(tmpDir, 'batches');
    const offsiteDir = path.join(tmpDir, 'offsite');
    fs.mkdirSync(liveUploads, { recursive: true });
    fs.mkdirSync(mirrorUploadsDir, { recursive: true });
    fs.mkdirSync(batchRoot, { recursive: true });
    fs.mkdirSync(offsiteDir, { recursive: true });

    const keyFile = path.join(tmpDir, 'inline-rollback.key');
    const wrongKeyFile = path.join(tmpDir, 'wrong.key');
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o400 });
    fs.writeFileSync(wrongKeyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o400 });

    const png = await makePng(210, 50, 50);
    const jpg = await makeJpg(50, 90, 210);
    const wrappedPngBase64 = png.toString('base64').replace(/(.{76})/g, '$1\r\n');
    const jpgBase64 = jpg.toString('base64');

    const origHtml1 = `<p>Email 1</p><IMG SRC="data:image/png;base64,${wrappedPngBase64}" alt="wrap"><img src='data:image/jpg;charset=utf-8;base64,${jpgBase64}'/>`;
    const origHtml2 = `<p>Email 2</p><img src="data:image/png;base64,${png.toString('base64')}">`;
    const origSha1 = sha256String(origHtml1);
    const origSha2 = sha256String(origHtml2);

    const db = createInMemoryMigrationDb([
        { id: 10, htmlBody: origHtml1 },
        { id: 20, htmlBody: origHtml2 },
    ]);

    const dry = await runDryRun({ sequelize: db.sequelize, limit: 10 });
    assert.equal(dry.rewritableEmails, 2);
    assert.equal(dry.totalImages, 3);
    assert.equal(dry.uniqueObjectCount, 2);
    assert.equal(fs.existsSync(path.join(liveUploads, 'mail-inline')), false);

    const prep = await runPrepare({
        sequelize: db.sequelize,
        EmailInlineImageRef: db.EmailInlineImageRef,
        batchId: 'pilot-001',
        batchRoot,
        uploadsRoot: liveUploads,
        rollbackKeyFile: keyFile,
        limit: 10,
    });
    assert.equal(prep.emailCount, 2);
    assert.equal(prep.uniqueObjectCount, 2);
    assert.equal(db.emails.get(10).htmlBody, origHtml1);
    assert.equal(db.refs.size, 0);

    await assert.rejects(
        () => runPrepare({
            sequelize: db.sequelize,
            EmailInlineImageRef: db.EmailInlineImageRef,
            batchId: 'pilot-001',
            batchRoot,
            uploadsRoot: liveUploads,
            rollbackKeyFile: keyFile,
            limit: 10,
        }),
        /already exists/,
    );

    mirrorUploadsLocal(liveUploads, mirrorUploadsDir);

    await assert.rejects(
        () => runVerify({
            sequelize: db.sequelize,
            batchId: 'pilot-001',
            batchRoot,
            uploadsRoot: liveUploads,
            mirrorUploadsRoot: mirrorUploadsDir,
            rollbackKeyFile: wrongKeyFile,
        }),
    );

    const ver = await runVerify({
        sequelize: db.sequelize,
        batchId: 'pilot-001',
        batchRoot,
        uploadsRoot: liveUploads,
        mirrorUploadsRoot: mirrorUploadsDir,
        rollbackKeyFile: keyFile,
    });
    assert.equal(ver.verifiedObjectCount, 2);
    assert.equal(ver.mirrorVerified, true);

    await assert.rejects(
        () => runApply({
            sequelize: db.sequelize,
            EmailInlineImageRef: db.EmailInlineImageRef,
            batchId: 'pilot-001',
            batchRoot,
            uploadsRoot: liveUploads,
            mirrorUploadsRoot: mirrorUploadsDir,
            offsiteReceiptPath: null,
            rollbackKeyFile: keyFile,
        }),
        /--offsite-receipt is strictly required/,
    );

    const offsiteReceiptPath = path.join(offsiteDir, 'offsite-receipt.json');
    fs.writeFileSync(offsiteReceiptPath, JSON.stringify({
        schema: 'mailflow-offsite-receipt/v1',
        backupDate: '2026-12-17',
        manifestSha256: prep.objectsSha256,
        verifiedObjectCount: 2,
        verifiedTotalBytes: ver.verifiedBytes,
        verifiedAt: new Date().toISOString(),
    }));

    const app1 = await runApply({
        sequelize: db.sequelize,
        EmailInlineImageRef: db.EmailInlineImageRef,
        batchId: 'pilot-001',
        batchRoot,
        uploadsRoot: liveUploads,
        mirrorUploadsRoot: mirrorUploadsDir,
        offsiteReceiptPath,
        rollbackKeyFile: keyFile,
    });
    assert.equal(app1.applied, 2);
    assert.equal(app1.alreadyApplied, 0);
    assert.equal(db.refs.size, 3);
    assert.ok(db.copies.get(10).includes('/api/uploads/mail-inline/'));
    assert.equal(db.emails.get(10).htmlBody, origHtml1);

    const app2 = await runApply({
        sequelize: db.sequelize,
        EmailInlineImageRef: db.EmailInlineImageRef,
        batchId: 'pilot-001',
        batchRoot,
        uploadsRoot: liveUploads,
        mirrorUploadsRoot: mirrorUploadsDir,
        offsiteReceiptPath,
        rollbackKeyFile: keyFile,
    });
    assert.equal(app2.applied, 0);
    assert.equal(app2.alreadyApplied, 2);

    const auditOk = await runAudit({ sequelize: db.sequelize, uploadsRoot: liveUploads });
    assert.equal(auditOk.ok, true);
    assert.equal(auditOk.checkedRefs, 3);
    assert.equal(auditOk.checkedUniqueObjects, 2);

    const rb = await runRollback({
        sequelize: db.sequelize,
        EmailInlineImageRef: db.EmailInlineImageRef,
        batchId: 'pilot-001',
        batchRoot,
        rollbackKeyFile: keyFile,
    });
    assert.equal(rb.rolledBack, 2);
    assert.equal(db.emails.get(10).htmlBody, origHtml1);
    assert.equal(db.emails.get(20).htmlBody, origHtml2);
    assert.equal(sha256String(db.emails.get(10).htmlBody), origSha1);
    assert.equal(sha256String(db.emails.get(20).htmlBody), origSha2);
    assert.equal(db.refs.size, 3);
});

test('rollback preserves pre-existing externalized ref reused by identical Base64 image and newly created refs', async (t) => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-rollback-preexisting-')));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const liveUploads = path.join(tmpDir, 'server/uploads');
    const mirrorUploadsDir = path.join(tmpDir, 'backups/uploads');
    const batchRoot = path.join(tmpDir, 'batches');
    fs.mkdirSync(liveUploads, { recursive: true });
    fs.mkdirSync(mirrorUploadsDir, { recursive: true });
    fs.mkdirSync(batchRoot, { recursive: true });

    const keyFile = path.join(tmpDir, 'inline-rollback.key');
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o400 });

    const pngA = await makePng(200, 30, 80);
    const pngB = await makePng(30, 120, 210);
    const storedA = await writeImmutableObject(pngA, { ext: 'png', uploadsRoot: liveUploads });
    const existingRefIdA = crypto.randomUUID();

    const origHtml = [
        `<p>Existing:</p><img src="/api/uploads/mail-inline/${existingRefIdA}">`,
        `<p>Duplicate raw:</p><img src="data:image/png;base64,${pngA.toString('base64')}">`,
        `<p>New raw:</p><img src="data:image/png;base64,${pngB.toString('base64')}">`,
    ].join('\n');
    const origSha = sha256String(origHtml);

    const db = createInMemoryMigrationDb([{ id: 77, htmlBody: origHtml }]);
    db.refs.set(existingRefIdA, {
        refId: existingRefIdA,
        emailId: 77,
        storageVersion: 1,
        sha256: storedA.sha256,
        mimeType: 'image/png',
        ext: 'png',
        sizeBytes: storedA.sizeBytes,
        width: 12,
        height: 10,
    });

    const prep = await runPrepare({
        sequelize: db.sequelize,
        EmailInlineImageRef: db.EmailInlineImageRef,
        batchId: 'mixed-rollback-01',
        batchRoot,
        uploadsRoot: liveUploads,
        rollbackKeyFile: keyFile,
        limit: 10,
    });
    assert.equal(prep.emailCount, 1);

    const manifest = JSON.parse(fs.readFileSync(path.join(batchRoot, 'mixed-rollback-01/manifest.json'), 'utf8'));
    const entryRefs = manifest.entries[0].refs;
    const refEntryA = entryRefs.find((r) => r.refId === existingRefIdA);
    const refEntryB = entryRefs.find((r) => r.refId !== existingRefIdA);
    assert.ok(refEntryA && refEntryA.preExisting === true);
    assert.ok(refEntryB && refEntryB.preExisting === false);

    mirrorUploadsLocal(liveUploads, mirrorUploadsDir);
    await runVerify({
        sequelize: db.sequelize,
        batchId: 'mixed-rollback-01',
        batchRoot,
        uploadsRoot: liveUploads,
        mirrorUploadsRoot: mirrorUploadsDir,
        rollbackKeyFile: keyFile,
    });

    const receiptPath = path.join(tmpDir, 'offsite-receipt.json');
    fs.writeFileSync(receiptPath, JSON.stringify({
        schema: 'mailflow-offsite-receipt/v1',
        batchId: 'mixed-rollback-01',
        backupDate: '2026-12-17',
        manifestSha256: prep.objectsSha256,
        verifiedObjectCount: 2,
        verifiedAt: new Date().toISOString(),
    }));

    const applied = await runApply({
        sequelize: db.sequelize,
        EmailInlineImageRef: db.EmailInlineImageRef,
        batchId: 'mixed-rollback-01',
        batchRoot,
        uploadsRoot: liveUploads,
        mirrorUploadsRoot: mirrorUploadsDir,
        offsiteReceiptPath: receiptPath,
        rollbackKeyFile: keyFile,
    });
    assert.equal(applied.applied, 1);
    assert.equal(db.refs.size, 2);
    assert.equal(db.refs.has(existingRefIdA), true);
    assert.equal(db.refs.has(refEntryB.refId), true);

    const rb = await runRollback({
        sequelize: db.sequelize,
        EmailInlineImageRef: db.EmailInlineImageRef,
        batchId: 'mixed-rollback-01',
        batchRoot,
        rollbackKeyFile: keyFile,
    });
    assert.equal(rb.rolledBack, 1);
    assert.equal(db.emails.get(77).htmlBody, origHtml);
    assert.equal(sha256String(db.emails.get(77).htmlBody), origSha);
    assert.equal(db.refs.has(existingRefIdA), true, 'pre-existing ref A MUST be preserved after rollback');
    assert.equal(db.refs.has(refEntryB.refId), true);
    assert.equal(db.refs.size, 2);

    const opened = await openVerifiedObjectFd({
        sha256: storedA.sha256,
        ext: 'png',
        expectedSizeBytes: storedA.sizeBytes,
        uploadsRoot: liveUploads,
        verifyHash: true,
    });
    try {
        assert.equal(opened.sizeBytes, pngA.length);
    } finally {
        await opened.fh.close();
    }
});
