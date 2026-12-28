'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Op, Sequelize, DataTypes } = require('sequelize');

const coreMigration = require('../migrations/20261228000000-v2-core-schema');
const {
    BODY_FETCH_PERMANENT_ERROR_CODES,
} = require('../services/imapSync/shared');
const {
    BODY_BACKFILL_SKIP_KEY_PREFIX,
    buildBodyBackfillSkipKey,
    defaultBodyBackfillSkipStore,
} = require('../services/imapSync/bodyBackfillSkipStore');
const { purgeExpiredEphemeralKeys } = require('../services/workerOwnership');

const TEST_DB_URL = process.env.BODY_BACKFILL_SKIP_TEST_POSTGRES_URL || '';
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

test('PostgreSQL integration: isolated schema, SQL NOT EXISTS before LIMIT 30, 2-strike promotion, stale-generation interleaving, source/generation invalidation, and expiry purge', { skip: !TEST_DB_URL }, async () => {
    const schemaName = `test_backfill_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const adminSequelize = new Sequelize(TEST_DB_URL, {
        logging: false,
        pool: { max: 2, min: 0, idle: 10000 },
    });
    let sequelize = null;
    let schemaCreated = false;

    try {
        await adminSequelize.authenticate();
        const [[dbInfo]] = await adminSequelize.query('SELECT current_database() AS db_name');
        assert.match(
            String(dbInfo?.db_name || ''),
            /(?:^|[_-])test(?:$|[_-])/i,
            `refusing to run integration test against non-test database: ${dbInfo?.db_name}`,
        );

        await adminSequelize.query(`CREATE SCHEMA "${schemaName}"`);
        schemaCreated = true;

        sequelize = new Sequelize(TEST_DB_URL, {
            logging: false,
            pool: { max: 8, min: 0, idle: 10000 },
            hooks: {
                afterConnect: async (connection) => {
                    await connection.query(`SET search_path TO "${schemaName}"`);
                },
            },
        });
        await sequelize.authenticate();

        await sequelize.transaction(async (transaction) => {
            await coreMigration.up({ sequelize, transaction });
        });

        const Email = sequelize.define('Email', {
            id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
            accountId: { type: DataTypes.INTEGER, allowNull: false },
            folder: { type: DataTypes.STRING, allowNull: false },
            imapUid: { type: DataTypes.INTEGER, allowNull: true },
            receivedAt: { type: DataTypes.DATE, allowNull: false },
            body: { type: DataTypes.TEXT, allowNull: true },
            htmlBody: { type: DataTypes.TEXT, allowNull: true },
        }, { tableName: 'Emails', timestamps: false });

        const [[acc1]] = await sequelize.query(
            `INSERT INTO "MailAccounts" ("email", "isActive", "removedAt") VALUES ('a1@example.test', TRUE, NULL) RETURNING "id"`,
        );
        const [[acc2]] = await sequelize.query(
            `INSERT INTO "MailAccounts" ("email", "isActive", "removedAt") VALUES ('a2@example.test', TRUE, NULL) RETURNING "id"`,
        );

        const querySweepCandidates = async (limit = 30) => {
            const excludeCond = defaultBodyBackfillSkipStore.buildSqlExcludeCondition({
                sequelize,
                ttlMs: 30 * DAY_MS,
            });
            assert.ok(excludeCond, 'expected PostgreSQL SQL exclusion literal');
            return Email.findAll({
                attributes: ['id', 'imapUid', 'accountId', 'folder', 'receivedAt', 'body', 'htmlBody'],
                where: {
                    [Op.and]: [
                        { imapUid: { [Op.ne]: null } },
                        { receivedAt: { [Op.lt]: new Date(Date.now() - 60 * 1000) } },
                        {
                            accountId: {
                                [Op.in]: sequelize.literal('(SELECT "id" FROM "MailAccounts" WHERE "removedAt" IS NULL)'),
                            },
                        },
                        sequelize.where(sequelize.fn('coalesce', sequelize.col('body'), ''), ''),
                        sequelize.where(sequelize.fn('coalesce', sequelize.col('htmlBody'), ''), ''),
                        excludeCond,
                    ],
                },
                order: [['receivedAt', 'DESC']],
                limit,
            });
        };

        // 1. Seed 35 newer empty-body emails (to be skipped) + 5 older unskipped empty-body emails
        const skippedEmails = [];
        const baseTs = Date.now() - 2 * 60 * 60 * 1000;
        for (let i = 0; i < 35; i++) {
            const row = await Email.create({
                accountId: acc1.id,
                folder: 'INBOX',
                imapUid: 1000 + i,
                receivedAt: new Date(baseTs + (100 + i) * 1000),
                body: '',
                htmlBody: '',
            });
            skippedEmails.push(row);
        }

        const unskippedEmails = [];
        for (let i = 0; i < 5; i++) {
            const row = await Email.create({
                accountId: acc1.id,
                folder: 'INBOX',
                imapUid: 2000 + i,
                receivedAt: new Date(baseTs + i * 1000),
                body: '',
                htmlBody: '',
            });
            unskippedEmails.push(row);
        }

        const trackedEmail = skippedEmails[0];
        await sequelize.query(
            `INSERT INTO "EmailImapUidClaims"
                ("accountId", "folder", "mailboxFingerprint", "uidValidity", "uidValidityKnown", "imapUid", "emailId", "createdAt", "updatedAt")
             VALUES ($1, 'INBOX', 'fp-gen-1', 5001, TRUE, $2, $3, NOW() - interval '1 hour', NOW() - interval '1 hour')`,
            { bind: [acc1.id, trackedEmail.imapUid, trackedEmail.id] },
        );

        // 2. Verify 2-strike progression + 30-day TTL (2,592,000,000ms > INT4 max) without overflow
        const nowMs = Date.now();
        const strike1 = await defaultBodyBackfillSkipStore.recordFailure({
            sequelize,
            emailId: trackedEmail.id,
            accountId: acc1.id,
            folder: 'INBOX',
            imapUid: trackedEmail.imapUid,
            mailboxFingerprint: 'fp-gen-1',
            uidValidity: 5001,
            claimSnapshot: { claimPresent: true, claimMailboxFingerprint: 'fp-gen-1', claimUidValidity: 5001 },
            code: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
            currentTime: nowMs,
            confirmDelayMs: 10 * MIN_MS,
            confirmWindowMs: DAY_MS,
            skipTtlMs: 30 * DAY_MS,
        });
        assert.equal(strike1.v, 1);
        assert.equal(strike1.state, 'pending_confirm');
        assert.equal(strike1.strikes, 1);
        assert.equal(strike1.claimPresent, true);
        assert.equal(strike1.claimMailboxFingerprint, 'fp-gen-1');
        assert.equal(strike1.claimUidValidity, 5001);

        // Inside 10m retryAfter: SQL excludes trackedEmail, and purgeExpiredEphemeralKeys keeps it
        await purgeExpiredEphemeralKeys(sequelize);
        assert.equal((await querySweepCandidates(50)).map(r => r.id).includes(trackedEmail.id), false);

        // Simulate retryAfter elapsed while expires remains +24h
        await sequelize.query(
            `UPDATE mail_ephemeral
             SET value = jsonb_set(value, '{retryAfter}', to_jsonb($2::text))
             WHERE key = $1`,
            { bind: [buildBodyBackfillSkipKey(trackedEmail.id), new Date(Date.now() - 60 * 1000).toISOString()] },
        );
        await purgeExpiredEphemeralKeys(sequelize);
        assert.equal((await querySweepCandidates(50)).map(r => r.id).includes(trackedEmail.id), true);

        // Strike 2 promotes trackedEmail to 30-day skipped
        const strike2 = await defaultBodyBackfillSkipStore.recordFailure({
            sequelize,
            emailId: trackedEmail.id,
            accountId: acc1.id,
            folder: 'INBOX',
            imapUid: trackedEmail.imapUid,
            mailboxFingerprint: 'fp-gen-1',
            uidValidity: 5001,
            claimSnapshot: { claimPresent: true, claimMailboxFingerprint: 'fp-gen-1', claimUidValidity: 5001 },
            code: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
            currentTime: Date.now(),
            confirmDelayMs: 10 * MIN_MS,
            confirmWindowMs: DAY_MS,
            skipTtlMs: 30 * DAY_MS,
        });
        assert.equal(strike2.state, 'skipped');
        assert.equal(strike2.strikes, 2);

        // Mark remaining 34 skipped emails as skipped (30-day TTL)
        for (let i = 1; i < skippedEmails.length; i++) {
            const row = skippedEmails[i];
            await defaultBodyBackfillSkipStore.recordFailure({
                sequelize,
                emailId: row.id,
                accountId: acc1.id,
                folder: 'INBOX',
                imapUid: row.imapUid,
                mailboxFingerprint: 'fp-gen-1',
                uidValidity: 5001,
                claimSnapshot: { claimPresent: false, claimMailboxFingerprint: null, claimUidValidity: null },
                code: BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
                immediateSkip: true,
                currentTime: Date.now(),
                skipTtlMs: 30 * DAY_MS,
            });
        }

        // 3. CRITICAL: SQL NOT EXISTS runs BEFORE LIMIT 30 (35 newer skipped emails must NOT starve 5 older unskipped emails)
        const candidates = await querySweepCandidates(30);
        assert.deepEqual(
            candidates.map(r => r.id).sort((a, b) => a - b),
            unskippedEmails.map(r => r.id).sort((a, b) => a - b),
        );

        // 4. CRITICAL INTERLEAVING RACE TEST:
        // Old-generation backfill captures sourceGeneration (fp-gen-1, 5001) & claimSnapshot (5001) ->
        // Concurrent sync inserts NEW generation claim (fp-gen-1, 5002) BEFORE recordFailure executes ->
        // recordFailure with old-generation failure MUST NOT bind old failure to 5002, MUST clear old skip,
        // and email MUST remain eligible for sweep under generation 5002!
        await sequelize.query(
            `INSERT INTO "EmailImapUidClaims"
                ("accountId", "folder", "mailboxFingerprint", "uidValidity", "uidValidityKnown", "imapUid", "emailId", "createdAt", "updatedAt")
             VALUES ($1, 'INBOX', 'fp-gen-1', 5002, TRUE, $2, $3, NOW(), NOW())`,
            { bind: [acc1.id, trackedEmail.imapUid, trackedEmail.id] },
        );

        const interleavedWithSnapshot = await defaultBodyBackfillSkipStore.recordFailure({
            sequelize,
            emailId: trackedEmail.id,
            accountId: acc1.id,
            folder: 'INBOX',
            imapUid: trackedEmail.imapUid,
            mailboxFingerprint: 'fp-gen-1',
            uidValidity: 5001,
            claimSnapshot: { claimPresent: true, claimMailboxFingerprint: 'fp-gen-1', claimUidValidity: 5001 },
            code: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
            currentTime: Date.now(),
            confirmDelayMs: 10 * MIN_MS,
            confirmWindowMs: DAY_MS,
            skipTtlMs: 30 * DAY_MS,
        });
        assert.equal(interleavedWithSnapshot, null, 'stale failure captured before new claim must be dropped');

        // Also verify without explicit claimSnapshot when old sourceGeneration mismatches latest claim
        const interleavedWithoutSnapshot = await defaultBodyBackfillSkipStore.recordFailure({
            sequelize,
            emailId: trackedEmail.id,
            accountId: acc1.id,
            folder: 'INBOX',
            imapUid: trackedEmail.imapUid,
            mailboxFingerprint: 'fp-gen-1',
            uidValidity: 5001,
            code: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
            currentTime: Date.now(),
            confirmDelayMs: 10 * MIN_MS,
            confirmWindowMs: DAY_MS,
            skipTtlMs: 30 * DAY_MS,
        });
        assert.equal(interleavedWithoutSnapshot, null, 'stale sourceGeneration must not bind to newer DB claim');

        const [staleKeyRows] = await sequelize.query(
            'SELECT key FROM mail_ephemeral WHERE key = $1',
            { bind: [buildBodyBackfillSkipKey(trackedEmail.id)] },
        );
        assert.equal(staleKeyRows.length, 0, 'stale interleaving must clear previous skip key');
        assert.equal(
            (await querySweepCandidates(30)).map(r => r.id).includes(trackedEmail.id),
            true,
            'email must NOT be skipped in new generation 5002 after stale old-generation failure',
        );

        // 5. Re-skip trackedEmail under new generation (5002), then verify mailboxFingerprint change invalidates it
        await defaultBodyBackfillSkipStore.recordFailure({
            sequelize,
            emailId: trackedEmail.id,
            accountId: acc1.id,
            folder: 'INBOX',
            imapUid: trackedEmail.imapUid,
            mailboxFingerprint: 'fp-gen-1',
            uidValidity: 5002,
            claimSnapshot: { claimPresent: true, claimMailboxFingerprint: 'fp-gen-1', claimUidValidity: 5002 },
            code: BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
            immediateSkip: true,
            currentTime: Date.now(),
            skipTtlMs: 30 * DAY_MS,
        });
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(trackedEmail.id), false);

        await sequelize.query(
            `INSERT INTO "EmailImapUidClaims"
                ("accountId", "folder", "mailboxFingerprint", "uidValidity", "uidValidityKnown", "imapUid", "emailId", "createdAt", "updatedAt")
             VALUES ($1, 'INBOX', 'fp-gen-2', 5002, TRUE, $2, $3, NOW() + interval '1 second', NOW() + interval '1 second')`,
            { bind: [acc1.id, trackedEmail.imapUid, trackedEmail.id] },
        );
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(trackedEmail.id), true, 'new mailboxFingerprint claim must auto-invalidate skip');

        // 6. Verify folder change, imapUid change, and newly created claim automatically invalidate skip
        const folderMovedEmail = skippedEmails[1];
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(folderMovedEmail.id), false);
        await sequelize.query(`UPDATE "Emails" SET "folder" = 'Archive' WHERE "id" = $1`, { bind: [folderMovedEmail.id] });
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(folderMovedEmail.id), true, 'folder change must auto-invalidate skip');

        const uidChangedEmail = skippedEmails[2];
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(uidChangedEmail.id), false);
        await sequelize.query(`UPDATE "Emails" SET "imapUid" = 999999 WHERE "id" = $1`, { bind: [uidChangedEmail.id] });
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(uidChangedEmail.id), true, 'imapUid change must auto-invalidate skip');

        const claimAddedEmail = skippedEmails[3];
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(claimAddedEmail.id), false);
        await sequelize.query(
            `INSERT INTO "EmailImapUidClaims"
                ("accountId", "folder", "mailboxFingerprint", "uidValidity", "uidValidityKnown", "imapUid", "emailId", "createdAt", "updatedAt")
             VALUES ($1, 'INBOX', 'fp-new', 7001, TRUE, $2, $3, NOW(), NOW())`,
            { bind: [acc1.id, claimAddedEmail.imapUid, claimAddedEmail.id] },
        );
        assert.equal((await querySweepCandidates(30)).map(r => r.id).includes(claimAddedEmail.id), true, 'newly created claim must auto-invalidate no-claim skip');

        // 7. Verify clearSkippedForAccount isolates accountId and unrelated mail_ephemeral prefixes
        const acc2Email = await Email.create({
            accountId: acc2.id,
            folder: 'INBOX',
            imapUid: 3001,
            receivedAt: new Date(baseTs),
            body: '',
            htmlBody: '',
        });
        await defaultBodyBackfillSkipStore.recordFailure({
            sequelize,
            emailId: acc2Email.id,
            accountId: acc2.id,
            folder: 'INBOX',
            imapUid: acc2Email.imapUid,
            claimSnapshot: { claimPresent: false, claimMailboxFingerprint: null, claimUidValidity: null },
            code: BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
            immediateSkip: true,
            currentTime: Date.now(),
            skipTtlMs: 30 * DAY_MS,
        });
        await sequelize.query(
            `INSERT INTO mail_ephemeral (key, value, expires)
             VALUES ('security-alert:normal:v1:1:abc', '{"v":1}'::jsonb, NOW() + interval '1 hour')`,
        );

        await defaultBodyBackfillSkipStore.clearSkippedForAccount({ sequelize, accountId: acc1.id, ttlMs: 30 * DAY_MS });
        const [remainingRows] = await sequelize.query('SELECT key FROM mail_ephemeral ORDER BY key ASC');
        assert.deepEqual(
            remainingRows.map(r => r.key),
            [buildBodyBackfillSkipKey(acc2Email.id), 'security-alert:normal:v1:1:abc'],
        );

        // 8. Verify workerOwnership.purgeExpiredEphemeralKeys cleans expired body-backfill skip keys
        await sequelize.query(
            `UPDATE mail_ephemeral SET expires = NOW() - interval '1 minute' WHERE key = $1`,
            { bind: [buildBodyBackfillSkipKey(acc2Email.id)] },
        );
        await purgeExpiredEphemeralKeys(sequelize);
        const [afterPurge] = await sequelize.query(
            'SELECT key FROM mail_ephemeral WHERE key LIKE $1',
            { bind: [`${BODY_BACKFILL_SKIP_KEY_PREFIX}%`] },
        );
        assert.equal(afterPurge.length, 0);
    } finally {
        if (sequelize) {
            await sequelize.close().catch(() => {});
        }
        if (schemaCreated) {
            await adminSequelize.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
        }
        await adminSequelize.close().catch(() => {});
    }
});
