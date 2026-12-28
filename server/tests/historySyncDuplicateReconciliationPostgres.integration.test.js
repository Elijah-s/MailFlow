'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Sequelize } = require('sequelize');

const {
    run,
    buildOperationCountsDigest,
    buildReconciliationPlanDigest,
} = require('../scripts/reconcile-history-sync-duplicates');
const {
    acquireTransactionAdvisoryLock,
    tryAcquireAdvisoryLock,
} = require('../services/dbLocks');
const { acquireRuntimeDatabaseLease } = require('../services/databaseMaintenanceLock');

const shouldRun = process.env.HISTORY_SYNC_RECONCILIATION_DB_INTEGRATION === '1';
const maybeTest = shouldRun ? test : test.skip;
const databaseUrl = process.env.HISTORY_SYNC_RECONCILIATION_DATABASE_URL;
const db = shouldRun ? new Sequelize(databaseUrl, { logging: false }) : null;

const WINDOW = Object.freeze({
    createdAfter: '2026-09-02T00:00:00.000Z',
    createdBefore: '2026-09-03T00:00:00.000Z',
    receivedBefore: '2026-09-02T00:00:00.000Z',
});

if (shouldRun) {
    test.after(async () => {
        await db.close().catch(() => {});
    });
}

function assertDisposableDatabase() {
    if (!databaseUrl) throw new Error('HISTORY_SYNC_RECONCILIATION_DATABASE_URL is required');
    if (process.env.NODE_ENV === 'production') {
        throw new Error('Refusing reconciliation integration writes in production mode');
    }
    if (
        process.env.HISTORY_SYNC_RECONCILIATION_DESTRUCTIVE_CONFIRMATION
        !== 'ephemeral-local-container-v1'
    ) {
        throw new Error('Refusing integration writes without the ephemeral database confirmation');
    }

    const target = new URL(databaseUrl);
    if (
        target.protocol !== 'postgres:'
        || target.hostname !== '127.0.0.1'
        || target.pathname !== '/history_sync_reconciliation_test'
        || decodeURIComponent(target.username) !== 'mail_admin'
    ) {
        throw new Error('Refusing integration writes outside a disposable reconciliation test database');
    }
}

function runOptions() {
    return {
        ...WINDOW,
        apply: false,
        help: false,
        backupConfirmed: null,
        expectedCandidateCount: null,
        expectedClassificationConflictCount: null,
        expectedIncomingCandidateCount: null,
        expectedIncomingDeleteCount: null,
        expectedOutgoingCandidateCount: null,
        expectedOutgoingDeleteCount: null,
        expectedPlanDigest: null,
        expectedOperationCountsDigest: null,
        maxDeleteCount: null,
        nodeEnv: 'test',
    };
}

function applyOptionsForPlan(plan, overrides = {}) {
    return {
        ...runOptions(),
        apply: true,
        backupConfirmed: 'disposable-integration-backup',
        expectedCandidateCount: plan.candidateCount,
        expectedClassificationConflictCount: plan.classificationConflictCount,
        expectedIncomingCandidateCount: plan.channels.incoming_historical.candidateCount,
        expectedIncomingDeleteCount: plan.channels.incoming_historical.deleteCount,
        expectedOutgoingCandidateCount: plan.channels.outgoing_sent_copy.candidateCount,
        expectedOutgoingDeleteCount: plan.channels.outgoing_sent_copy.deleteCount,
        expectedPlanDigest: buildReconciliationPlanDigest(plan),
        expectedOperationCountsDigest: buildOperationCountsDigest(plan.operationCounts),
        maxDeleteCount: plan.deleteCount,
        ...overrides,
    };
}

async function quietly(callback) {
    const originalLog = console.log;
    console.log = () => {};
    try {
        return await callback();
    } finally {
        console.log = originalLog;
    }
}

async function resetAndSeed() {
    await db.query('DROP SCHEMA public CASCADE');
    await db.query('CREATE SCHEMA public');
    await db.query(`
        CREATE TABLE "Emails" (
            "id" INTEGER PRIMARY KEY,
            "messageId" TEXT NOT NULL,
            "accountId" INTEGER NOT NULL,
            "from" TEXT NOT NULL,
            "to" TEXT NULL,
            "cc" TEXT NULL,
            "bcc" TEXT NULL,
            "recipientInfoIncomplete" BOOLEAN NOT NULL DEFAULT FALSE,
            "recipientInfoReason" TEXT NULL,
            "subject" TEXT NOT NULL,
            "body" TEXT NULL,
            "htmlBody" TEXT NULL,
            "receivedAt" TIMESTAMPTZ NOT NULL,
            "hasAttachment" BOOLEAN NOT NULL DEFAULT FALSE,
            "attachments" JSONB NULL,
            "status" TEXT NULL,
            "category" TEXT NULL,
            "handlingStatus" TEXT NULL,
            "isReplied" BOOLEAN NOT NULL DEFAULT FALSE,
            "isForwarded" BOOLEAN NOT NULL DEFAULT FALSE,
            "assignedTo" INTEGER NULL,
            "replyTo" INTEGER NULL,
            "sentBy" INTEGER NULL,
            "sentAt" TIMESTAMPTZ NULL,
            "imapUid" BIGINT NULL,
            "notes" TEXT NULL,
            "direction" TEXT NOT NULL,
            "spamAnalyzed" BOOLEAN NOT NULL DEFAULT FALSE,
            "spamAnalysisResult" JSONB NULL,
            "disputeInfo" JSONB NULL,
            "createdAt" TIMESTAMPTZ NOT NULL
        );

        CREATE TABLE "EmailImapUidClaims" (
            "id" BIGINT PRIMARY KEY,
            "accountId" INTEGER NOT NULL,
            "folder" TEXT NOT NULL,
            "mailboxFingerprint" TEXT NULL,
            "uidValidity" BIGINT NULL,
            "uidValidityKnown" BOOLEAN NOT NULL,
            "imapUid" BIGINT NOT NULL,
            "emailId" INTEGER NULL REFERENCES "Emails"("id"),
            "updatedAt" TIMESTAMPTZ NOT NULL
        );

        CREATE TABLE "BotNotificationIngressFacts" (
            "emailId" INTEGER PRIMARY KEY REFERENCES "Emails"("id"),
            "notificationEligibility" TEXT NOT NULL
        );
        CREATE TABLE "TranslationJobs" (
            "id" INTEGER PRIMARY KEY,
            "emailId" INTEGER NOT NULL REFERENCES "Emails"("id"),
            "status" TEXT NOT NULL
        );
        CREATE TABLE "TranslationCaches" (
            "id" INTEGER PRIMARY KEY,
            "emailId" INTEGER NOT NULL REFERENCES "Emails"("id")
        );
        CREATE TABLE "ThreadSummaryCaches" (
            "id" INTEGER PRIMARY KEY,
            "seedEmailId" INTEGER NOT NULL REFERENCES "Emails"("id")
        );
        CREATE TABLE "DisputeQueryLogs" (
            "id" INTEGER PRIMARY KEY,
            "emailId" INTEGER NOT NULL REFERENCES "Emails"("id")
        );
        CREATE TABLE "EmailTickets" (
            "id" INTEGER PRIMARY KEY,
            "emailId" INTEGER NOT NULL REFERENCES "Emails"("id"),
            "category" TEXT NULL,
            "priority" TEXT NULL,
            "assignedTo" INTEGER NULL,
            "status" TEXT NULL,
            "receivedAt" TIMESTAMPTZ NULL,
            "assignedAt" TIMESTAMPTZ NULL,
            "resolvedAt" TIMESTAMPTZ NULL,
            "closedAt" TIMESTAMPTZ NULL,
            "responseTime" INTEGER NULL,
            "resolutionTime" INTEGER NULL,
            "notes" TEXT NULL
        );
        CREATE TABLE "EmailProcessingEvents" (
            "id" INTEGER PRIMARY KEY,
            "emailId" INTEGER NOT NULL REFERENCES "Emails"("id"),
            "ticketId" INTEGER NULL REFERENCES "EmailTickets"("id"),
            "eventType" TEXT NOT NULL
        );
        CREATE TABLE "TokenUsageLogs" (
            "id" INTEGER PRIMARY KEY,
            "emailId" INTEGER NOT NULL REFERENCES "Emails"("id"),
            "updatedAt" TIMESTAMPTZ NOT NULL
        );
        CREATE TABLE "OutboundSendAttempts" (
            "id" UUID PRIMARY KEY,
            "sourceEmailId" INTEGER NOT NULL REFERENCES "Emails"("id"),
            "outgoingEmailId" INTEGER NULL REFERENCES "Emails"("id")
        );
    `);

    await db.query(`
        INSERT INTO "Emails" (
            "id", "messageId", "accountId", "from", "to", "cc", "bcc",
            "recipientInfoIncomplete", "recipientInfoReason", "subject", "body", "htmlBody",
            "receivedAt", "hasAttachment", "attachments", "status", "category",
            "handlingStatus", "isReplied", "isForwarded", "assignedTo", "replyTo",
            "sentBy", "sentAt", "imapUid", "notes", "direction", "createdAt"
        ) VALUES
        (
            101, '<same@example.test>#legacy', 7, 'sender@example.test', 'inbox@example.test', NULL, NULL,
            FALSE, NULL, 'same subject', 'same plain body', '<p>same html body</p>',
            '2026-06-01T10:00:00Z', FALSE, '[]'::jsonb, 'resolved', 'billing',
            'replied_closed', TRUE, FALSE, NULL, NULL, NULL, NULL, NULL, NULL,
            'incoming', '2026-06-01T10:00:01Z'
        ),
        (
            202, '<same@example.test>#known', 7, 'sender@example.test', 'inbox@example.test', NULL, NULL,
            FALSE, NULL, 'same subject', 'same plain body', '<p>same html body</p>',
            '2026-06-01T10:00:00Z', FALSE, '[]'::jsonb, 'resolved', 'billing',
            'replied_closed', TRUE, FALSE, NULL, NULL, NULL, NULL, NULL, NULL,
            'incoming', '2026-09-02T10:00:00Z'
        );

        INSERT INTO "EmailImapUidClaims" (
            "id", "accountId", "folder", "mailboxFingerprint", "uidValidity",
            "uidValidityKnown", "imapUid", "emailId", "updatedAt"
        ) VALUES
            (1000, 7, 'INBOX', NULL, NULL, FALSE, 88, 101, NOW()),
            (1001, 7, 'INBOX', 'fingerprint', 9000, TRUE, 88, 202, NOW());

        INSERT INTO "BotNotificationIngressFacts" VALUES (202, 'historical');
        INSERT INTO "TranslationJobs" VALUES (2001, 202, 'succeeded');
        INSERT INTO "TranslationCaches" VALUES (2002, 202);
        INSERT INTO "ThreadSummaryCaches" VALUES (2003, 202);
        INSERT INTO "DisputeQueryLogs" VALUES (2004, 202);
        INSERT INTO "EmailTickets" (
            "id", "emailId", "category", "priority", "assignedTo", "status", "receivedAt",
            "assignedAt", "resolvedAt", "closedAt", "responseTime", "resolutionTime", "notes"
        ) VALUES (2005, 202, 'billing', 'normal', NULL, 'closed', '2026-06-01T10:00:00Z',
                  NULL, NULL, '2026-06-01T10:10:00Z', NULL, NULL, NULL);
        INSERT INTO "EmailProcessingEvents" VALUES (2006, 202, 2005, 'handled_inferred');
        INSERT INTO "TokenUsageLogs" VALUES (2007, 202, NOW());
    `);
}

async function seedOutgoingSentCopy() {
    await db.query(`
        INSERT INTO "Emails" (
            "id", "messageId", "accountId", "from", "to", "cc", "bcc",
            "recipientInfoIncomplete", "recipientInfoReason", "subject", "body", "htmlBody",
            "receivedAt", "hasAttachment", "attachments", "status", "category",
            "handlingStatus", "isReplied", "isForwarded", "assignedTo", "replyTo",
            "sentBy", "sentAt", "imapUid", "notes", "direction", "createdAt"
        ) VALUES
        (
            301, '<outgoing@example.test>', 7, 'support@example.test', 'customer@example.test', NULL, NULL,
            FALSE, NULL, 'manual reply', 'local reply body', '<p>local reply body</p>',
            '2026-09-01T12:00:00Z', FALSE, '[]'::jsonb, 'resolved', NULL,
            NULL, FALSE, FALSE, NULL, NULL, 42, '2026-09-01T12:00:00Z', NULL, NULL,
            'outgoing', '2026-09-01T12:00:01Z'
        ),
        (
            302, '<outgoing@example.test>#7:Sent:sent-fingerprint:9000:99', 7,
            'support@example.test', 'customer@example.test', NULL, NULL,
            FALSE, NULL, 'manual reply', 'local reply body\n\nquoted original',
            '<div>local reply body</div><blockquote>quoted original</blockquote>',
            '2026-09-01T12:01:00Z', FALSE, '[]'::jsonb, 'pending', NULL,
            NULL, FALSE, FALSE, NULL, NULL, NULL, NULL, 99, NULL,
            'outgoing', '2026-09-02T12:01:01Z'
        );
        INSERT INTO "EmailImapUidClaims" (
            "id", "accountId", "folder", "mailboxFingerprint", "uidValidity",
            "uidValidityKnown", "imapUid", "emailId", "updatedAt"
        ) VALUES (1002, 7, 'Sent', 'sent-fingerprint', 9000, TRUE, 99, 302, NOW());
        INSERT INTO "TranslationJobs" VALUES (2101, 302, 'succeeded'), (2105, 302, 'failed');
        INSERT INTO "TranslationCaches" VALUES (2102, 302);
        INSERT INTO "ThreadSummaryCaches" VALUES (2103, 302);
        INSERT INTO "TokenUsageLogs" VALUES (2104, 302, NOW());
    `);
}

async function scalar(sql, replacements = {}) {
    const [rows] = await db.query(sql, { replacements });
    return Number(rows[0].value);
}

async function assertFixtureUntouched() {
    assert.equal(await scalar('SELECT count(*) AS value FROM "Emails"'), 2);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "EmailImapUidClaims" WHERE "id" = 1001'), 202);
    assert.equal(await scalar('SELECT count(*) AS value FROM "TranslationJobs"'), 1);
    assert.equal(await scalar('SELECT count(*) AS value FROM "EmailTickets"'), 1);
    assert.equal(await scalar('SELECT count(*) AS value FROM "EmailProcessingEvents"'), 1);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "TokenUsageLogs" WHERE "id" = 2007'), 202);
}

maybeTest('transaction attachment lock excludes cleanup sessions until commit', async () => {
    assertDisposableDatabase();
    await db.authenticate();
    const lockName = `imap-attachment-staging:integration-${process.pid}`;
    const transaction = await db.transaction();

    try {
        await acquireTransactionAdvisoryLock(db, lockName, transaction);
        const blockedCleanup = await tryAcquireAdvisoryLock(db, lockName);
        assert.equal(blockedCleanup.acquired, false);
    } finally {
        await transaction.rollback();
    }

    const cleanup = await tryAcquireAdvisoryLock(db, lockName);
    assert.equal(cleanup.acquired, true);
    await cleanup.release();
});

maybeTest('real PostgreSQL reconciliation handles incoming and outgoing channels independently', async () => {
    assertDisposableDatabase();
    await db.authenticate();

    await resetAndSeed();
    await seedOutgoingSentCopy();

    const dryRun = await quietly(() => run(runOptions(), db));
    assert.equal(dryRun.plan.candidateCount, 2);
    assert.equal(dryRun.plan.repairableCount, 2);
    assert.equal(dryRun.plan.classificationConflictCount, 0);
    assert.equal(dryRun.plan.channels.outgoing_sent_copy.candidateCount, 1);
    assert.equal(dryRun.plan.channels.incoming_historical.candidateCount, 1);
    assert.equal(dryRun.plan.operationCounts.byChannel.outgoing_sent_copy.deleteEmails, 1);
    assert.equal(dryRun.plan.operationCounts.byChannel.outgoing_sent_copy.reparentTokenUsageLogs, 1);
    assert.equal(dryRun.plan.operationCounts.byChannel.outgoing_sent_copy.deleteTerminalTranslationJobs, 2);
    assert.equal(dryRun.plan.operationCounts.byChannel.outgoing_sent_copy.deleteTranslationCaches, 1);
    assert.equal(dryRun.plan.operationCounts.byChannel.outgoing_sent_copy.deleteThreadSummaryCaches, 1);
    assert.equal(dryRun.plan.operationCounts.byChannel.incoming_historical.deleteEmails, 1);

    const applied = await quietly(() => run(applyOptionsForPlan(dryRun.plan), db));
    assert.equal(applied.plan.deleteCount, 2);
    assert.equal(await scalar('SELECT count(*) AS value FROM "Emails"'), 2);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "EmailImapUidClaims" WHERE "id" = 1001'), 101);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "EmailImapUidClaims" WHERE "id" = 1002'), 301);
    assert.equal(await scalar('SELECT "imapUid" AS value FROM "Emails" WHERE "id" = 301'), 99);
    assert.equal(await scalar('SELECT count(*) AS value FROM "TranslationJobs" WHERE "emailId" = 302'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "TranslationCaches" WHERE "emailId" = 302'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "ThreadSummaryCaches" WHERE "seedEmailId" = 302'), 0);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "TokenUsageLogs" WHERE "id" = 2104'), 301);
    const [canonicalRows] = await db.query('SELECT "body", "category" FROM "Emails" WHERE "id" = 301');
    assert.equal(canonicalRows[0].body, 'local reply body');
    const [incomingRows] = await db.query('SELECT "category" FROM "Emails" WHERE "id" = 101');
    assert.equal(incomingRows[0].category, 'billing');

    const repeated = await quietly(() => run(runOptions(), db));
    assert.equal(repeated.plan.candidateCount, 0);
    assert.equal(repeated.plan.deleteCount, 0);
});

maybeTest('active outgoing translation jobs remain intact during an exact-gated apply', async () => {
    assertDisposableDatabase();
    await db.authenticate();

    await resetAndSeed();
    await db.query('UPDATE "Emails" SET "body" = \'different body\' WHERE "id" = 202');
    await seedOutgoingSentCopy();
    await db.query(`
        UPDATE "TranslationJobs" SET "status" = 'queued' WHERE "id" = 2101;
        UPDATE "TranslationJobs" SET "status" = 'running' WHERE "id" = 2105;
        INSERT INTO "TranslationJobs" VALUES (2106, 302, 'retrying');
    `);

    const blocked = await quietly(() => run(runOptions(), db));
    assert.equal(blocked.plan.candidateCount, 1);
    assert.equal(blocked.plan.repairableCount, 0);
    assert.deepEqual(blocked.plan.rejectedCandidates[0].blockerIds, ['ACTIVE_TRANSLATION_JOB']);

    const applied = await quietly(() => run(applyOptionsForPlan(blocked.plan), db));
    assert.equal(applied.plan.deleteCount, 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "Emails" WHERE "id" = 302'), 1);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "EmailImapUidClaims" WHERE "id" = 1002'), 302);
    assert.equal(await scalar('SELECT count(*) AS value FROM "TranslationJobs" WHERE "emailId" = 302'), 3);
});

maybeTest('incoming classification conflict requires its exact gate and preserves canonical classification', async () => {
    assertDisposableDatabase();
    await db.authenticate();

    await resetAndSeed();
    await db.query(`
        UPDATE "Emails" SET "category" = 'sales' WHERE "id" = 202;
        UPDATE "EmailTickets" SET "category" = 'sales' WHERE "emailId" = 202;
    `);
    const dryRun = await quietly(() => run(runOptions(), db));
    assert.equal(dryRun.plan.candidateCount, 1);
    assert.equal(dryRun.plan.repairableCount, 1);
    assert.equal(dryRun.plan.classificationConflictCount, 1);

    await assert.rejects(
        () => quietly(() => run(applyOptionsForPlan(dryRun.plan, {
            expectedClassificationConflictCount: 0,
        }), db)),
        error => error?.code === 'CLASSIFICATION_CONFLICT_COUNT_MISMATCH',
    );
    const applied = await quietly(() => run(applyOptionsForPlan(dryRun.plan), db));
    assert.equal(applied.plan.deleteCount, 1);
    const [canonical] = await db.query('SELECT "category" FROM "Emails" WHERE "id" = 101');
    assert.equal(canonical[0].category, 'billing');
    assert.equal(await scalar('SELECT count(*) AS value FROM "Emails" WHERE "id" = 202'), 0);
});

maybeTest('real PostgreSQL apply is atomic, idempotent, and fail-closed for references', async () => {
    assertDisposableDatabase();
    await db.authenticate();

    await resetAndSeed();
    const dryRun = await quietly(() => run(runOptions(), db));
    assert.equal(dryRun.plan.candidateCount, 1);
    assert.equal(dryRun.plan.repairableCount, 1);
    assert.equal(dryRun.plan.operationCounts.deleteEmails, 1);

    await db.query('INSERT INTO "TranslationCaches" VALUES (2999, 202)');
    await assert.rejects(
        () => quietly(() => run(applyOptionsForPlan(dryRun.plan), db)),
        error => error?.code === 'OPERATION_COUNTS_DIGEST_MISMATCH',
    );
    await db.query('DELETE FROM "TranslationCaches" WHERE "id" = 2999');

    const runtimeDb = new Sequelize(databaseUrl, { logging: false });
    const runtimeLease = await acquireRuntimeDatabaseLease(runtimeDb);
    try {
        await assert.rejects(
            () => quietly(() => run(applyOptionsForPlan(dryRun.plan), db)),
            error => error?.code === 'RUNTIME_DATABASE_LEASE_ACTIVE',
        );
        await assertFixtureUntouched();
    } finally {
        await runtimeLease.release();
        await runtimeDb.close();
    }

    const applied = await quietly(() => run(applyOptionsForPlan(dryRun.plan), db));
    assert.equal(applied.plan.deleteCount, 1);
    assert.equal(await scalar('SELECT count(*) AS value FROM "Emails" WHERE "id" = 202'), 0);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "EmailImapUidClaims" WHERE "id" = 1001'), 101);
    assert.equal(await scalar('SELECT count(*) AS value FROM "BotNotificationIngressFacts"'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "TranslationJobs"'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "TranslationCaches"'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "ThreadSummaryCaches"'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "DisputeQueryLogs"'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "EmailTickets"'), 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "EmailProcessingEvents"'), 0);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "TokenUsageLogs" WHERE "id" = 2007'), 101);

    const repeated = await quietly(() => run(runOptions(), db));
    assert.equal(repeated.plan.candidateCount, 0);
    assert.equal(repeated.plan.deleteCount, 0);

    await resetAndSeed();
    await db.query(`
        UPDATE "Emails"
           SET "spamAnalyzed" = TRUE,
               "spamAnalysisResult" = '{"isLegitimate":false}'::jsonb,
               "disputeInfo" = '{"hasDispute":false}'::jsonb
         WHERE "id" = 202
    `);
    const aiFactsBlocked = await quietly(() => run(runOptions(), db));
    assert.equal(aiFactsBlocked.plan.repairableCount, 0);
    assert.deepEqual(
        aiFactsBlocked.plan.rejectedCandidates[0].blockerIds,
        ['EMAIL_DISPUTE_INFO', 'EMAIL_SPAM_ANALYSIS'],
    );
    const aiFactsNoOpApply = await quietly(() => run(applyOptionsForPlan(aiFactsBlocked.plan), db));
    assert.equal(aiFactsNoOpApply.plan.deleteCount, 0);
    await assertFixtureUntouched();

    await resetAndSeed();
    await db.query(`
        CREATE FUNCTION reject_duplicate_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF OLD."id" = 202 THEN
                RAISE EXCEPTION 'injected duplicate delete failure';
            END IF;
            RETURN OLD;
        END;
        $$;
        CREATE TRIGGER reject_duplicate_delete_trigger
            BEFORE DELETE ON "Emails"
            FOR EACH ROW EXECUTE FUNCTION reject_duplicate_delete();
    `);
    const triggerPlan = await quietly(() => run(runOptions(), db));
    await assert.rejects(
        () => quietly(() => run(applyOptionsForPlan(triggerPlan.plan), db)),
        /injected duplicate delete failure/,
    );
    await assertFixtureUntouched();

    await resetAndSeed();
    await db.query(`
        INSERT INTO "Emails" (
            "id", "messageId", "accountId", "from", "to", "cc", "bcc",
            "recipientInfoIncomplete", "recipientInfoReason", "subject", "body", "htmlBody",
            "receivedAt", "hasAttachment", "attachments", "status", "category",
            "handlingStatus", "isReplied", "isForwarded", "assignedTo", "replyTo",
            "sentBy", "sentAt", "notes", "direction", "createdAt"
        ) VALUES (
            999, '<other@example.test>', 7, 'other@example.test', 'inbox@example.test', NULL, NULL,
            FALSE, NULL, 'other subject', 'other body', NULL,
            '2026-06-01T11:00:00Z', FALSE, '[]'::jsonb, 'completed', NULL,
            NULL, TRUE, FALSE, NULL, NULL, NULL, NULL, NULL, 'incoming', '2026-06-01T11:00:01Z'
        );
        INSERT INTO "EmailProcessingEvents" VALUES (3000, 999, 2005, 'handled_inferred');
    `);
    const crossEmailEventBlocked = await quietly(() => run(runOptions(), db));
    assert.equal(crossEmailEventBlocked.plan.repairableCount, 0);
    assert.ok(crossEmailEventBlocked.plan.rejectedCandidates[0].blockerIds.includes('INCONSISTENT_TICKET_EVENT'));
    const crossEmailNoOpApply = await quietly(() => run(applyOptionsForPlan(crossEmailEventBlocked.plan), db));
    assert.equal(crossEmailNoOpApply.plan.deleteCount, 0);
    assert.equal(await scalar('SELECT count(*) AS value FROM "Emails"'), 3);
    assert.equal(await scalar('SELECT count(*) AS value FROM "EmailProcessingEvents"'), 2);
    assert.equal(await scalar('SELECT count(*) AS value FROM "EmailProcessingEvents" WHERE "id" = 3000'), 1);
    assert.equal(await scalar('SELECT "emailId" AS value FROM "EmailImapUidClaims" WHERE "id" = 1001'), 202);

    await resetAndSeed();
    await db.query(`
        CREATE TABLE "BotNotificationEvents" (
            "id" INTEGER PRIMARY KEY,
            "emailId" INTEGER NOT NULL REFERENCES "Emails"("id")
        );
        INSERT INTO "BotNotificationEvents" VALUES (3001, 202);
    `);
    const businessBlocked = await quietly(() => run(runOptions(), db));
    assert.equal(businessBlocked.plan.repairableCount, 0);
    assert.deepEqual(businessBlocked.plan.rejectedCandidates[0].blockerIds, ['BOT_NOTIFICATION_EVENT']);
    const noOpApply = await quietly(() => run(applyOptionsForPlan(businessBlocked.plan), db));
    assert.equal(noOpApply.plan.deleteCount, 0);
    await assertFixtureUntouched();

    await resetAndSeed();
    await db.query(`
        INSERT INTO "OutboundSendAttempts" ("id", "sourceEmailId", "outgoingEmailId")
        VALUES ('00000000-0000-0000-0000-000000000001', 202, NULL);
    `);
    const outboundAttemptBlocked = await quietly(() => run(runOptions(), db));
    assert.equal(outboundAttemptBlocked.plan.repairableCount, 0);
    assert.ok(
        outboundAttemptBlocked.plan.rejectedCandidates[0].blockerIds
            .includes('OUTBOUND_SEND_ATTEMPT_REFERENCE'),
    );
    const outboundAttemptNoOpApply = await quietly(() => run(applyOptionsForPlan(outboundAttemptBlocked.plan), db));
    assert.equal(outboundAttemptNoOpApply.plan.deleteCount, 0);
    await assertFixtureUntouched();

    await resetAndSeed();
    await db.query(`
        CREATE TABLE "NeutralReferences" (
            "id" INTEGER PRIMARY KEY,
            "resourceId" INTEGER NULL,
            "metadata" JSONB NULL
        );
        INSERT INTO "NeutralReferences" VALUES (
            3002,
            202,
            '{"refs":{"ids":[202]}}'::jsonb
        );
    `);
    const unknownReferencePlan = await quietly(() => run(runOptions(), db));
    await assert.rejects(
        () => quietly(() => run(applyOptionsForPlan(unknownReferencePlan.plan), db)),
        error => error?.code === 'GLOBAL_REFERENCE_BLOCKED',
    );
    await assertFixtureUntouched();
});
