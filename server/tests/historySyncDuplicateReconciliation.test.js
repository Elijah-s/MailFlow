'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    REQUIRED_TABLE_COLUMNS,
    parseArgs,
    assertApplyAllowed,
    haveMatchingBodyCarriers,
    extractRfcMessageIdBase,
    haveMatchingRfcBase,
    haveCompatibleRecipients,
    haveExactMatchingRecipients,
    buildOperationCountsDigest,
    buildReconciliationPlanDigest,
    normalizeAttachmentMetadata,
    attachmentsHaveMatchingMetadata,
    resolveStoredAttachmentPath,
    compareAttachmentContent,
    compareOutgoingAttachmentContent,
    evaluateCandidateCore,
    evaluateOutgoingSentCopyCore,
    analyzeSchemaReferences,
    findJsonEmailIdReferences,
    scanJsonEmailReferences,
    scanUnregisteredIntegerReferences,
    buildCandidateSql,
    buildOutgoingCandidateSql,
    isEmptyTicket,
    isRedundantTerminalTicket,
    duplicateEmailBehaviorBlockers,
    evaluateCandidateDependencies,
    printUsage,
    publicPlan,
} = require('../scripts/reconcile-history-sync-duplicates');

const WINDOW_ARGS = [
    '--created-after=2026-09-02T00:00:00.000Z',
    '--created-before=2026-09-03T00:00:00.000Z',
    '--received-before=2026-09-01T00:00:00.000Z',
];

function expectCode(fn, code) {
    assert.throws(fn, error => error?.code === code);
}

function applyPlan(overrides = {}) {
    return {
        schemaErrorIds: [],
        globalBlockerIds: [],
        candidateCount: 2,
        repairableCount: 1,
        deleteCount: 1,
        classificationConflictCount: 0,
        candidates: [{ channel: 'outgoing_sent_copy', duplicateEmailId: 302, canonicalEmailId: 301 }],
        repairableCandidates: [{ channel: 'outgoing_sent_copy', duplicateEmailId: 302, canonicalEmailId: 301 }],
        rejectedCandidates: [],
        excludedCandidates: [],
        operationCounts: { reparentKnownClaims: 1, deleteEmails: 1 },
        channels: {
            incoming_historical: {
                candidateCount: 1,
                deleteCount: 0,
            },
            outgoing_sent_copy: {
                candidateCount: 1,
                deleteCount: 1,
            },
        },
        ...overrides,
    };
}

function applyOptions(overrides = {}, plan = applyPlan()) {
    return {
        apply: true,
        backupConfirmed: 'backup-id',
        expectedCandidateCount: 2,
        maxDeleteCount: 1,
        expectedClassificationConflictCount: 0,
        expectedIncomingCandidateCount: 1,
        expectedIncomingDeleteCount: 0,
        expectedOutgoingCandidateCount: 1,
        expectedOutgoingDeleteCount: 1,
        expectedPlanDigest: buildReconciliationPlanDigest(plan),
        expectedOperationCountsDigest: buildOperationCountsDigest(plan.operationCounts),
        ...overrides,
    };
}

function baseCandidate(overrides = {}) {
    const candidate = {
        knownClaim: {
            id: '1001',
            accountId: 7,
            folder: 'Source/Archive',
            mailboxFingerprint: 'fingerprint',
            uidValidity: '90071992547409930',
            uidValidityKnown: true,
            imapUid: '88',
            emailId: 202,
        },
        unknownClaim: {
            id: '1000',
            accountId: 7,
            folder: 'Source/Archive',
            mailboxFingerprint: null,
            uidValidity: null,
            uidValidityKnown: false,
            imapUid: '88',
            emailId: 101,
        },
        canonical: {
            id: 101,
            accountId: 7,
            folder: 'INBOX',
            messageId: '<same@example.test>#legacy',
            from: 'sender-value',
            to: 'first@example.test',
            cc: null,
            bcc: null,
            recipientInfoIncomplete: false,
            recipientInfoReason: null,
            subject: 'subject-value',
            body: 'plain body',
            htmlBody: '<p>html body</p>',
            receivedAt: '2026-06-01T10:00:00.000Z',
            hasAttachment: false,
            attachments: [],
            direction: 'incoming',
            createdAt: '2026-06-01T10:00:01.000Z',
        },
        duplicate: {
            id: 202,
            accountId: 7,
            folder: 'Source/Archive',
            messageId: '<same@example.test>#known-generation',
            from: 'sender-value',
            to: 'first@example.test',
            cc: null,
            bcc: null,
            recipientInfoIncomplete: false,
            recipientInfoReason: null,
            subject: 'subject-value',
            body: 'plain body',
            htmlBody: '<p>html body</p>',
            receivedAt: '2026-06-01T10:04:59.999Z',
            hasAttachment: false,
            attachments: [],
            direction: 'incoming',
            createdAt: '2026-09-02T10:00:00.000Z',
            status: 'pending',
            category: null,
            handlingStatus: null,
            isReplied: false,
            isForwarded: false,
            assignedTo: null,
            replyTo: null,
            sentBy: null,
            sentAt: null,
            notes: null,
            spamAnalyzed: false,
            spamAnalysisResult: null,
            disputeInfo: null,
        },
    };
    return {
        ...candidate,
        ...overrides,
        knownClaim: { ...candidate.knownClaim, ...(overrides.knownClaim || {}) },
        unknownClaim: { ...candidate.unknownClaim, ...(overrides.unknownClaim || {}) },
        canonical: { ...candidate.canonical, ...(overrides.canonical || {}) },
        duplicate: { ...candidate.duplicate, ...(overrides.duplicate || {}) },
    };
}

function emptyDependencies(candidate = baseCandidate()) {
    return {
        claims: [{ ...candidate.knownClaim }],
        replies: [],
        ingressFacts: [],
        botEvents: [],
        senderNotes: [],
        draftReplies: [],
        translationCaches: [],
        threadSummaryCaches: [],
        translationJobs: [],
        tickets: [],
        ticketAssignments: [],
        processingEvents: [],
        disputeLogs: [],
        qualityCases: [],
        tokenUsageLogs: [],
        outboundSendAttempts: [],
    };
}

function outgoingCandidate(overrides = {}) {
    const candidate = baseCandidate();
    const result = {
        ...candidate,
        channel: 'outgoing_sent_copy',
        unknownClaim: null,
        knownClaim: {
            ...candidate.knownClaim,
            folder: 'Sent',
            emailId: 302,
            mailboxFingerprint: 'sent-fingerprint',
            uidValidity: '9000',
            imapUid: '99',
        },
        canonical: {
            ...candidate.canonical,
            id: 301,
            accountId: 7,
            messageId: '<outgoing@example.test>',
            from: 'support@example.test',
            to: 'customer@example.test',
            subject: 'manual reply',
            body: 'local reply body',
            htmlBody: '<p>local reply body</p>',
            receivedAt: '2026-09-02T12:00:00.000Z',
            createdAt: '2026-09-02T12:00:01.000Z',
            direction: 'outgoing',
            sentBy: 42,
            sentAt: '2026-09-02T12:00:00.000Z',
            imapUid: null,
        },
        duplicate: {
            ...candidate.duplicate,
            id: 302,
            accountId: 7,
            messageId: '<outgoing@example.test>#7:Sent:sent-fingerprint:9000:99',
            from: 'support@example.test',
            to: 'customer@example.test',
            subject: 'manual reply',
            body: 'local reply body\n\nquoted original',
            htmlBody: '<div>local reply body</div><blockquote>quoted original</blockquote>',
            receivedAt: '2026-09-02T12:01:00.000Z',
            createdAt: '2026-09-02T12:01:01.000Z',
            direction: 'outgoing',
            status: 'pending',
            category: null,
            handlingStatus: null,
            isReplied: false,
            isForwarded: false,
            assignedTo: null,
            replyTo: null,
            sentBy: null,
            sentAt: null,
            notes: null,
            spamAnalyzed: false,
            spamAnalysisResult: null,
            disputeInfo: null,
            attachments: [{ filename: 'wire.pdf', size: 10, contentType: 'application/pdf' }],
        },
    };
    return {
        ...result,
        ...overrides,
        knownClaim: { ...result.knownClaim, ...(overrides.knownClaim || {}) },
        canonical: { ...result.canonical, ...(overrides.canonical || {}) },
        duplicate: { ...result.duplicate, ...(overrides.duplicate || {}) },
        unknownClaim: overrides.unknownClaim === undefined ? null : overrides.unknownClaim,
    };
}

function terminalIncomingCandidate(overrides = {}) {
    const candidate = baseCandidate({
        canonical: {
            status: 'resolved',
            handlingStatus: 'replied_closed',
            isReplied: true,
            category: 'billing',
        },
        duplicate: {
            status: 'resolved',
            handlingStatus: 'replied_closed',
            isReplied: true,
            category: 'billing',
        },
    });
    return { ...candidate, ...overrides };
}

function redundantTerminalTicket(overrides = {}) {
    return {
        id: 2005,
        emailId: 202,
        category: null,
        priority: 'normal',
        assignedTo: null,
        status: 'closed',
        receivedAt: '2026-06-01T10:00:00.000Z',
        assignedAt: null,
        resolvedAt: null,
        closedAt: '2026-06-01T10:10:00.000Z',
        responseTime: null,
        resolutionTime: null,
        notes: null,
        ...overrides,
    };
}

test('parseArgs defaults to dry-run and requires all three bounded timestamps', () => {
    const options = parseArgs(WINDOW_ARGS, { NODE_ENV: 'test' });
    assert.equal(options.apply, false);
    assert.equal(options.createdAfter, '2026-09-02T00:00:00.000Z');
    assert.equal(options.createdBefore, '2026-09-03T00:00:00.000Z');
    assert.equal(options.receivedBefore, '2026-09-01T00:00:00.000Z');
    assert.equal(options.expectedCandidateCount, null);
    assert.equal(options.expectedIncomingCandidateCount, null);
    assert.equal(options.expectedIncomingDeleteCount, null);
    assert.equal(options.expectedOutgoingCandidateCount, null);
    assert.equal(options.expectedOutgoingDeleteCount, null);
    assert.equal(options.maxDeleteCount, null);
    assert.equal(options.nodeEnv, 'test');

    expectCode(() => parseArgs(WINDOW_ARGS.slice(0, 2), {}), 'MISSING_TIME_BOUND');
});

test('parseArgs rejects unsafe windows, duplicate arguments, and malformed counts', () => {
    expectCode(() => parseArgs([
        '--created-after=2026-09-02T00:00:00Z',
        '--created-before=2026-09-01T00:00:00Z',
        '--received-before=2026-08-01T00:00:00Z',
    ]), 'INVALID_CREATED_WINDOW');
    expectCode(() => parseArgs([...WINDOW_ARGS, WINDOW_ARGS[0]]), 'DUPLICATE_ARGUMENT');
    expectCode(() => parseArgs([...WINDOW_ARGS, '--expected-candidate-count=1.5']), 'INVALID_COUNT_ARGUMENT');
    expectCode(() => parseArgs([...WINDOW_ARGS, '--unknown=value']), 'UNKNOWN_ARGUMENT');
});

test('parseArgs accepts the complete apply gate arguments', () => {
    const options = parseArgs([
        ...WINDOW_ARGS,
        '--apply',
        '--backup-confirmed=backup-20260902',
        '--expected-candidate-count=98',
        '--max-delete-count=96',
        '--expected-classification-conflict-count=2',
        '--expected-incoming-candidate-count=60',
        '--expected-incoming-delete-count=59',
        '--expected-outgoing-candidate-count=38',
        '--expected-outgoing-delete-count=37',
        `--expected-plan-digest=${'a'.repeat(64)}`,
        `--expected-operation-counts-digest=${'b'.repeat(64)}`,
    ]);
    assert.equal(options.apply, true);
    assert.equal(options.backupConfirmed, 'backup-20260902');
    assert.equal(options.expectedCandidateCount, 98);
    assert.equal(options.maxDeleteCount, 96);
    assert.equal(options.expectedClassificationConflictCount, 2);
    assert.equal(options.expectedIncomingCandidateCount, 60);
    assert.equal(options.expectedIncomingDeleteCount, 59);
    assert.equal(options.expectedOutgoingCandidateCount, 38);
    assert.equal(options.expectedOutgoingDeleteCount, 37);
    assert.equal(options.expectedPlanDigest, 'a'.repeat(64));
    assert.equal(options.expectedOperationCountsDigest, 'b'.repeat(64));
});

test('printUsage lists independent incoming and outgoing apply gates', () => {
    let output = '';
    const originalLog = console.log;
    console.log = value => {
        output += value;
    };
    try {
        printUsage();
    } finally {
        console.log = originalLog;
    }

    for (const argumentName of [
        '--expected-incoming-candidate-count=<count>',
        '--expected-incoming-delete-count=<count>',
        '--expected-outgoing-candidate-count=<count>',
        '--expected-outgoing-delete-count=<count>',
        '--expected-plan-digest=<sha256>',
        '--expected-operation-counts-digest=<sha256>',
    ]) {
        assert.match(output, new RegExp(argumentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
});

test('publicPlan keeps outgoing unknown claim ids nullable', () => {
    const candidate = outgoingCandidate();
    const plan = publicPlan({
        potentialCount: 1,
        candidateCount: 1,
        repairableCount: 1,
        rejectedCount: 0,
        excludedCandidates: [],
        deleteCount: 1,
        classificationConflictCount: 0,
        channels: {},
        schemaErrorIds: [],
        globalBlockerIds: [],
        operationCounts: {},
        candidates: [candidate],
        repairableCandidates: [candidate],
        rejectedCandidates: [],
    }, 'DRY_RUN');

    assert.equal(plan.candidateIds[0].knownClaimId, '1001');
    assert.equal(plan.candidateIds[0].unknownClaimId, null);
});

test('apply rejects a missing backup and all global and channel count gates must be exact', () => {
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ backupConfirmed: null })),
        'BACKUP_CONFIRMATION_REQUIRED',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ expectedCandidateCount: 3 })),
        'CANDIDATE_COUNT_MISMATCH',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ maxDeleteCount: 2 })),
        'DELETE_COUNT_MISMATCH',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ expectedClassificationConflictCount: 1 })),
        'CLASSIFICATION_CONFLICT_COUNT_MISMATCH',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ expectedClassificationConflictCount: null })),
        'EXPECTED_CLASSIFICATION_CONFLICT_COUNT_REQUIRED',
    );
    for (const [optionName, errorCode] of [
        ['expectedIncomingCandidateCount', 'EXPECTED_INCOMING_CANDIDATE_COUNT_REQUIRED'],
        ['expectedIncomingDeleteCount', 'EXPECTED_INCOMING_DELETE_COUNT_REQUIRED'],
        ['expectedOutgoingCandidateCount', 'EXPECTED_OUTGOING_CANDIDATE_COUNT_REQUIRED'],
        ['expectedOutgoingDeleteCount', 'EXPECTED_OUTGOING_DELETE_COUNT_REQUIRED'],
    ]) {
        expectCode(
            () => assertApplyAllowed(applyPlan(), applyOptions({ [optionName]: null })),
            errorCode,
        );
    }
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ expectedIncomingCandidateCount: 2 })),
        'INCOMING_CANDIDATE_COUNT_MISMATCH',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ expectedIncomingDeleteCount: 1 })),
        'INCOMING_DELETE_COUNT_MISMATCH',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ expectedOutgoingCandidateCount: 2 })),
        'OUTGOING_CANDIDATE_COUNT_MISMATCH',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan(), applyOptions({ expectedOutgoingDeleteCount: 0 })),
        'OUTGOING_DELETE_COUNT_MISMATCH',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan({
            channels: {
                incoming_historical: { candidateCount: 2, deleteCount: 1 },
                outgoing_sent_copy: { candidateCount: 0, deleteCount: 0 },
            },
        }), applyOptions()),
        'INCOMING_CANDIDATE_COUNT_MISMATCH',
    );
    const conflictPlan = applyPlan({ classificationConflictCount: 1 });
    assert.equal(assertApplyAllowed(conflictPlan, applyOptions({
        expectedClassificationConflictCount: 1,
    }, conflictPlan)), true);
    assert.equal(assertApplyAllowed(applyPlan(), applyOptions()), true);
});

test('apply binds both operation counts and candidate identities to the reviewed dry-run', () => {
    const plan = applyPlan();
    expectCode(
        () => assertApplyAllowed(plan, applyOptions({ expectedOperationCountsDigest: null }, plan)),
        'EXPECTED_OPERATION_COUNTS_DIGEST_REQUIRED',
    );
    expectCode(
        () => assertApplyAllowed(plan, applyOptions({ expectedPlanDigest: null }, plan)),
        'EXPECTED_PLAN_DIGEST_REQUIRED',
    );

    const operationDrift = applyPlan({
        operationCounts: { reparentKnownClaims: 1, reparentTokenUsageLogs: 1, deleteEmails: 1 },
    });
    expectCode(
        () => assertApplyAllowed(operationDrift, applyOptions({}, plan)),
        'OPERATION_COUNTS_DIGEST_MISMATCH',
    );

    const candidateDrift = applyPlan({
        candidates: [{ channel: 'outgoing_sent_copy', duplicateEmailId: 402, canonicalEmailId: 401 }],
        repairableCandidates: [{ channel: 'outgoing_sent_copy', duplicateEmailId: 402, canonicalEmailId: 401 }],
    });
    expectCode(
        () => assertApplyAllowed(candidateDrift, applyOptions({}, plan)),
        'PLAN_DIGEST_MISMATCH',
    );
});

test('apply rejects schema drift and JSON/global blockers before count acceptance', () => {
    expectCode(
        () => assertApplyAllowed(applyPlan({ schemaErrorIds: ['UNKNOWN_EMAIL_FK:Other.emailId'] }), applyOptions()),
        'SCHEMA_REFERENCE_POLICY_BLOCKED',
    );
    expectCode(
        () => assertApplyAllowed(applyPlan({ globalBlockerIds: ['JSON_EMAIL_ID_REFERENCE'] }), applyOptions()),
        'GLOBAL_REFERENCE_BLOCKED',
    );
    assert.equal(assertApplyAllowed(applyPlan(), { apply: false }), true);
});

test('all populated body carriers must match exactly and at least one must be non-empty', () => {
    assert.equal(haveMatchingBodyCarriers(
        { body: 'same', htmlBody: '<p>same</p>' },
        { body: 'same', htmlBody: '<p>same</p>' },
    ), true);
    assert.equal(haveMatchingBodyCarriers(
        { body: 'same', htmlBody: '<p>left</p>' },
        { body: 'same', htmlBody: '<p>right</p>' },
    ), false);
    assert.equal(haveMatchingBodyCarriers(
        { body: 'same', htmlBody: null },
        { body: 'same', htmlBody: '<p>extra</p>' },
    ), false);
    assert.equal(haveMatchingBodyCarriers(
        { body: '', htmlBody: null },
        { body: '  ', htmlBody: null },
    ), false);
});

test('RFC base preserves the original Message-ID across derived suffixes', () => {
    assert.equal(extractRfcMessageIdBase('<id@example.test>#1:INBOX:uid'), '<id@example.test>');
    assert.equal(extractRfcMessageIdBase('gen-1-INBOX-10'), null);
    assert.equal(
        haveMatchingRfcBase('<id@example.test>#legacy', '<id@example.test>#known'),
        true,
    );
    assert.equal(haveMatchingRfcBase('gen-old', 'gen-new'), false);
    assert.equal(haveMatchingRfcBase('<a@example.test>', '<b@example.test>'), false);
    assert.equal(haveMatchingRfcBase('<a@example.test>', 'gen-new'), false);
    assert.equal(haveMatchingRfcBase('<a@example.test>unexpected', '<a@example.test>'), false);
});

test('outgoing sent-copy core identity is strict while body carriers may differ', () => {
    const candidate = outgoingCandidate();
    assert.equal(haveExactMatchingRecipients(candidate.canonical, candidate.duplicate), true);
    assert.deepEqual(evaluateOutgoingSentCopyCore(candidate), { matches: true, reasonIds: [] });

    for (const overrides of [
        { knownClaim: { accountId: 8 } },
        { knownClaim: { folder: 'Archive' } },
        { duplicate: { accountId: 8 } },
        { duplicate: { messageId: '<outgoing@example.test>#7:Sent:sent-fingerprint:9000:98' } },
        { duplicate: { from: 'other@example.test' } },
        { duplicate: { subject: 'other subject' } },
        { duplicate: { to: 'other@example.test' } },
        { duplicate: { sentBy: 8 } },
        { duplicate: { status: 'resolved' } },
        { canonical: { sentBy: null } },
    ]) {
        assert.equal(evaluateOutgoingSentCopyCore(outgoingCandidate(overrides)).matches, false);
    }
});

test('outgoing SQL discovers canonical records without claims and only sent-folder copies', () => {
    const sql = buildOutgoingCandidateSql({ lock: true, includeImapUid: true });
    assert.match(sql, /NOT EXISTS[\s\S]+canonical_claim/);
    assert.match(sql, /substring\(duplicate_email\."messageId" FROM/);
    assert.match(sql, /FOR UPDATE OF known_claim, duplicate_email, canonical_email/);
    assert.match(sql, /:sentFolders/);
    assert.match(sql, /duplicate_email\."receivedAt" < :receivedBefore/);
});

test('recipient compatibility only permits explicit or pre-cutover additive enrichment', () => {
    const exact = {
        to: 'A@example.test, b@example.test',
        cc: 'c@example.test',
        bcc: null,
        createdAt: '2026-06-01T00:00:00.000Z',
        direction: 'incoming',
    };
    assert.equal(haveCompatibleRecipients(exact, {
        ...exact,
        to: 'b@example.test, a@example.test',
    }), true);
    assert.equal(haveCompatibleRecipients(exact, {
        ...exact,
        to: 'a@example.test, b@example.test, added@example.test',
    }), false);

    const legacy = { ...exact, createdAt: '2026-02-01T00:00:00.000Z' };
    assert.equal(haveCompatibleRecipients(legacy, {
        ...legacy,
        to: 'a@example.test, b@example.test, added@example.test',
    }), true);
    assert.equal(haveCompatibleRecipients(legacy, {
        ...legacy,
        to: 'a@example.test, b@example.test, added@example.test',
        bcc: 'hidden@example.test',
    }), false);
    assert.equal(haveCompatibleRecipients(legacy, {
        ...legacy,
        to: 'different@example.test',
    }), false);

    const incomplete = {
        ...exact,
        direction: 'outgoing',
        to: 'mailbox@example.test',
        recipientInfoIncomplete: true,
        recipientInfoReason: 'sent_copy_missing_recipients',
    };
    assert.equal(haveCompatibleRecipients(incomplete, {
        ...incomplete,
        to: 'customer@example.test',
    }), false);
    assert.equal(haveCompatibleRecipients(incomplete, {
        ...incomplete,
        to: 'mailbox@example.test, customer@example.test',
    }), true);
});

test('attachment metadata is path/hash independent but otherwise exact and order independent', () => {
    const left = [
        { filename: 'a.pdf', path: '/api/uploads/left-a', size: 10, contentType: 'application/pdf', sha256: 'old' },
        { filename: 'b.txt', path: '/api/uploads/left-b', size: 5, type: 'text/plain', disposition: 'attachment' },
    ];
    const right = [
        { filename: 'b.txt', path: '/api/uploads/right-b', size: '5', contentType: 'text/plain', disposition: 'attachment' },
        { filename: 'a.pdf', path: '/api/uploads/right-a', size: 10, type: 'application/pdf', sha256: 'different' },
    ];
    assert.deepEqual(normalizeAttachmentMetadata(left[0]), {
        contentType: 'application/pdf',
        filename: 'a.pdf',
        size: 10,
    });
    assert.equal(attachmentsHaveMatchingMetadata(left, right), true);
    assert.equal(attachmentsHaveMatchingMetadata(left, [
        { ...right[0], disposition: 'inline' },
        right[1],
    ]), false);
    assert.equal(attachmentsHaveMatchingMetadata(left, [{ ...left[0], size: 11 }]), false);
});

test('attachment comparison reads both files and rejects missing or different content', async t => {
    const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-duplicate-attachments-'));
    t.after(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(uploadsDir, 'canonical.bin'), 'same bytes');
    fs.writeFileSync(path.join(uploadsDir, 'duplicate.bin'), 'same bytes');
    fs.writeFileSync(path.join(uploadsDir, 'different.bin'), 'different bytes');

    const metadata = { filename: 'invoice.bin', size: 10, contentType: 'application/octet-stream' };
    const canonical = {
        hasAttachment: true,
        attachments: [{ ...metadata, path: '/api/uploads/canonical.bin', sha256: '0'.repeat(64) }],
    };
    const duplicate = {
        hasAttachment: true,
        attachments: [{ ...metadata, path: '/api/uploads/duplicate.bin', sha256: 'f'.repeat(64) }],
    };
    const same = await compareAttachmentContent(canonical, duplicate, { uploadsDir });
    assert.equal(same.matches, true);
    assert.equal(same.duplicateDescriptors.length, 1);
    assert.notEqual(same.duplicateDescriptors[0].sha256, 'f'.repeat(64));

    const different = await compareAttachmentContent(canonical, {
        ...duplicate,
        attachments: [{ ...metadata, path: '/api/uploads/different.bin' }],
    }, { uploadsDir });
    assert.equal(different.matches, false);
    assert.equal(different.reasonId, 'ATTACHMENT_HASH_MISMATCH');

    const missing = await compareAttachmentContent(canonical, {
        ...duplicate,
        attachments: [{ ...metadata, path: '/api/uploads/missing.bin' }],
    }, { uploadsDir });
    assert.equal(missing.matches, false);
    assert.equal(missing.reasonId, 'ATTACHMENT_FILE_UNVERIFIABLE');

    const falseFlagsWithRows = await compareAttachmentContent(
        { ...canonical, hasAttachment: false },
        { ...duplicate, hasAttachment: false },
        { uploadsDir },
    );
    assert.equal(falseFlagsWithRows.matches, false);
    assert.equal(falseFlagsWithRows.reasonId, 'ATTACHMENT_FLAG_MISMATCH');

    const outgoingSame = await compareOutgoingAttachmentContent(canonical, {
        ...duplicate,
        attachments: [{
            filename: 'renamed-wire-copy.bin',
            size: 10,
            contentType: 'application/x-provider-wrapper',
            path: '/api/uploads/duplicate.bin',
        }],
    }, { uploadsDir });
    assert.equal(outgoingSame.matches, true);

    const outgoingDifferent = await compareOutgoingAttachmentContent(canonical, {
        ...duplicate,
        attachments: [{
            filename: 'renamed-wire-copy.bin',
            size: 15,
            contentType: 'application/x-provider-wrapper',
            path: '/api/uploads/different.bin',
        }],
    }, { uploadsDir });
    assert.equal(outgoingDifferent.matches, false);
    assert.equal(outgoingDifferent.reasonId, 'ATTACHMENT_HASH_MISMATCH');
});

test('attachment path resolution is confined to a direct uploads child', () => {
    const root = path.join(os.tmpdir(), 'uploads-root');
    assert.equal(resolveStoredAttachmentPath('/api/uploads/file.bin', root), path.join(root, 'file.bin'));
    assert.equal(resolveStoredAttachmentPath('/api/uploads/%2e%2e%2fsecret', root), null);
    assert.equal(resolveStoredAttachmentPath('/api/uploads/subdir/file.bin', root), null);
    assert.equal(resolveStoredAttachmentPath('/api/uploads/file.bin?download=1', root), null);
    assert.equal(resolveStoredAttachmentPath('/api/uploads/file.bin#fragment', root), null);
    assert.equal(resolveStoredAttachmentPath('/api/uploads/%66ile.bin', root), null);
    assert.equal(resolveStoredAttachmentPath('/uploads/file.bin', root), null);
    assert.equal(resolveStoredAttachmentPath('/other/file.bin', root), null);
});

test('candidate identity uses claim source folder and ignores Email.folder drift', () => {
    const candidate = baseCandidate({
        canonical: { folder: 'INBOX' },
        duplicate: { folder: 'Archive/AI-restored' },
    });
    assert.deepEqual(evaluateCandidateCore(candidate), { matches: true, reasonIds: [] });

    const wrongClaimFolder = baseCandidate({ unknownClaim: { folder: 'Other/Source' } });
    assert.equal(evaluateCandidateCore(wrongClaimFolder).matches, false);
    assert.ok(evaluateCandidateCore(wrongClaimFolder).reasonIds.includes('CLAIM_SOURCE_MISMATCH'));
});

test('candidate identity rejects a second differing body carrier and a five-minute boundary', () => {
    const bodyMismatch = baseCandidate({ duplicate: { htmlBody: '<p>changed</p>' } });
    assert.ok(evaluateCandidateCore(bodyMismatch).reasonIds.includes('BODY_CARRIER_MISMATCH'));

    const timeBoundary = baseCandidate({ duplicate: { receivedAt: '2026-06-01T10:05:00.000Z' } });
    assert.ok(evaluateCandidateCore(timeBoundary).reasonIds.includes('RECEIVED_AT_MISMATCH'));
});

function coreSchemaColumns() {
    const rows = [];
    for (const tableName of ['Emails', 'EmailImapUidClaims']) {
        for (const columnName of REQUIRED_TABLE_COLUMNS[tableName]) {
            rows.push({
                tableName,
                columnName,
                dataType: columnName.toLowerCase().includes('id') || columnName === 'replyTo' ? 'integer' : 'text',
                udtName: columnName.toLowerCase().includes('id') || columnName === 'replyTo' ? 'int4' : 'text',
            });
        }
    }
    return rows;
}

test('schema analysis rejects every unlisted scalar/FK and JSON email-id column', () => {
    const inventory = {
        columns: [
            ...coreSchemaColumns(),
            { tableName: 'UnexpectedRefs', columnName: 'emailId', dataType: 'integer', udtName: 'int4' },
            { tableName: 'UnexpectedJson', columnName: 'relatedEmailIds', dataType: 'jsonb', udtName: 'jsonb' },
        ],
        foreignKeys: [{
            sourceTable: 'UnexpectedRefs',
            sourceColumn: 'emailId',
            targetTable: 'Emails',
            targetColumn: 'id',
        }],
    };
    const result = analyzeSchemaReferences(inventory);
    assert.ok(result.errorIds.includes('UNKNOWN_EMAIL_FK:UnexpectedRefs.emailId'));
    assert.ok(result.errorIds.includes('UNKNOWN_EMAIL_ID_COLUMN:UnexpectedRefs.emailId'));
    assert.ok(result.errorIds.includes('UNKNOWN_JSON_EMAIL_ID_COLUMN:UnexpectedJson.relatedEmailIds'));
});

test('schema analysis registers both outbound attempt email references as blocking policies', () => {
    const result = analyzeSchemaReferences({
        columns: [
            ...coreSchemaColumns(),
            { tableName: 'OutboundSendAttempts', columnName: 'id', dataType: 'uuid', udtName: 'uuid' },
            { tableName: 'OutboundSendAttempts', columnName: 'sourceEmailId', dataType: 'integer', udtName: 'int4' },
            { tableName: 'OutboundSendAttempts', columnName: 'outgoingEmailId', dataType: 'integer', udtName: 'int4' },
        ],
        foreignKeys: [
            {
                sourceTable: 'OutboundSendAttempts',
                sourceColumn: 'sourceEmailId',
                targetTable: 'Emails',
                targetColumn: 'id',
            },
            {
                sourceTable: 'OutboundSendAttempts',
                sourceColumn: 'outgoingEmailId',
                targetTable: 'Emails',
                targetColumn: 'id',
            },
        ],
    });

    assert.deepEqual(result.errorIds, []);
});

test('JSON reference traversal finds arrays and nested email objects without matching unrelated IDs', () => {
    const targets = new Set([101, 202, 303]);
    assert.deepEqual(findJsonEmailIdReferences([202, 999], targets, { rootKey: 'contextEmailIds' }), [202]);
    assert.deepEqual(findJsonEmailIdReferences({ nested: { email: { id: '303' } } }, targets), [303]);
    assert.deepEqual(findJsonEmailIdReferences({ orderId: 202, count: 303 }, targets), []);
});

test('unregistered JSON columns scan every nested numeric value regardless of key name', async () => {
    const calls = [];
    const db = {
        async query(sql, options) {
            calls.push({ sql, options });
            return [[{ value: { metadata: { refs: { ids: [202] } } } }]];
        },
    };
    const found = await scanJsonEmailReferences(db, {
        jsonColumns: [{ tableName: 'AuditRows', columnName: 'metadata' }],
    }, [202]);

    assert.deepEqual([...found], [202]);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /FROM "AuditRows"/);
});

test('unregistered integer columns block a candidate even when their name is neutral', async () => {
    const db = {
        async query(sql) {
            if (sql.includes('"resourceId"')) return [[{ value: 202 }]];
            return [[]];
        },
    };
    const blockers = await scanUnregisteredIntegerReferences(db, {
        columns: [
            { tableName: 'AuditRows', columnName: 'id', dataType: 'integer', udtName: 'int4' },
            { tableName: 'AuditRows', columnName: 'resourceId', dataType: 'integer', udtName: 'int4' },
        ],
        foreignKeys: [],
    }, [202]);

    assert.deepEqual([...blockers], ['UNREGISTERED_INTEGER_REFERENCE:AuditRows.resourceId']);
});

test('locked candidate SQL uses FOR UPDATE and claim folder identity only', () => {
    const sql = buildCandidateSql({ lock: true });
    assert.match(sql, /FOR UPDATE OF known_claim, unknown_claim, duplicate_email, canonical_email/);
    assert.match(sql, /unknown_claim\."folder" = known_claim\."folder"/);
    assert.doesNotMatch(sql, /duplicate_email\."folder"/);
    assert.doesNotMatch(sql, /canonical_email\."folder"/);
});

test('empty ticket definition rejects assignment, notes, and workflow progress', () => {
    const ticket = {
        category: null,
        priority: 'normal',
        assignedTo: null,
        status: 'open',
        receivedAt: new Date(),
        assignedAt: null,
        resolvedAt: null,
        closedAt: null,
        responseTime: null,
        resolutionTime: null,
        notes: null,
    };
    assert.equal(isEmptyTicket(ticket), true);
    assert.equal(isEmptyTicket({ ...ticket, assignedTo: 5 }), false);
    assert.equal(isEmptyTicket({ ...ticket, notes: 'manual' }), false);
    assert.equal(isEmptyTicket({ ...ticket, status: 'resolved' }), false);
});

test('incoming reconciliation requires a unique redundant terminal ticket', () => {
    assert.equal(isRedundantTerminalTicket(redundantTerminalTicket()), true);
    assert.equal(isRedundantTerminalTicket(
        redundantTerminalTicket({ category: 'billing' }),
        'billing',
    ), true);
    assert.equal(isRedundantTerminalTicket(
        redundantTerminalTicket({ category: 'sales' }),
        'billing',
    ), false);
    assert.equal(isRedundantTerminalTicket(
        redundantTerminalTicket({ category: 'billing' }),
        null,
    ), false);
    assert.equal(isRedundantTerminalTicket(redundantTerminalTicket({ status: 'open' })), false);
    assert.equal(isRedundantTerminalTicket(redundantTerminalTicket({ resolutionTime: 4 })), false);
    assert.equal(isRedundantTerminalTicket(redundantTerminalTicket({ assignedTo: 7 })), false);
    assert.equal(isRedundantTerminalTicket(redundantTerminalTicket({ notes: 'manual' })), false);
});

test('dependency policy allows only terminal derived rows and handled_inferred', () => {
    const candidate = {
        ...terminalIncomingCandidate(),
        duplicateEmailId: 202,
        canonicalEmailId: 101,
    };
    const dependencies = emptyDependencies(candidate);
    dependencies.translationJobs.push({ id: 1, emailId: 202, status: 'succeeded' });
    dependencies.tickets.push(redundantTerminalTicket({ category: 'billing' }));
    dependencies.processingEvents.push({ id: 2, emailId: 202, ticketId: null, eventType: 'handled_inferred' });
    dependencies.tokenUsageLogs.push({ id: 3, emailId: 202 });
    const safe = evaluateCandidateDependencies(candidate, dependencies);
    assert.deepEqual(safe.blockerIds, []);
    assert.equal(safe.rows.translationJobs.length, 1);
    assert.equal(safe.rows.processingEvents.length, 1);
    assert.equal(safe.rows.tokenUsageLogs.length, 1);

    dependencies.translationJobs.push({ id: 4, emailId: 202, status: 'retrying' });
    dependencies.processingEvents.push({ id: 5, emailId: 202, ticketId: null, eventType: 'assigned' });
    dependencies.botEvents.push({ id: 6, emailId: 202 });
    const blocked = evaluateCandidateDependencies(candidate, dependencies);
    assert.ok(blocked.blockerIds.includes('ACTIVE_TRANSLATION_JOB'));
    assert.ok(blocked.blockerIds.includes('NON_INFERRED_PROCESSING_EVENT'));
    assert.ok(blocked.blockerIds.includes('BOT_NOTIFICATION_EVENT'));
});

test('outgoing reconciliation preserves usage and removes only completed AI derivatives', () => {
    const candidate = outgoingCandidate({ duplicateEmailId: 302, canonicalEmailId: 301 });
    const dependencies = emptyDependencies(candidate);
    dependencies.translationJobs.push({ id: 1, emailId: 302, status: 'succeeded' });
    dependencies.translationCaches.push({ id: 2, emailId: 302 });
    dependencies.threadSummaryCaches.push({ id: 3, seedEmailId: 302 });
    dependencies.tokenUsageLogs.push({ id: 4, emailId: 302 });

    const safe = evaluateCandidateDependencies(candidate, dependencies);
    assert.deepEqual(safe.blockerIds, []);
    assert.equal(safe.rows.translationJobs.length, 1);
    assert.equal(safe.rows.translationCaches.length, 1);
    assert.equal(safe.rows.threadSummaryCaches.length, 1);
    assert.equal(safe.rows.tokenUsageLogs.length, 1);

    dependencies.translationJobs.push({ id: 5, emailId: 302, status: 'running' });
    const activeJob = evaluateCandidateDependencies(candidate, dependencies);
    assert.ok(activeJob.blockerIds.includes('ACTIVE_TRANSLATION_JOB'));
    assert.deepEqual(activeJob.rows.translationJobs, [{ id: 1, emailId: 302, status: 'succeeded' }]);
});

test('processing event linked through a duplicate ticket must belong to the duplicate email', () => {
    const candidate = {
        ...terminalIncomingCandidate(),
        duplicateEmailId: 202,
        canonicalEmailId: 101,
    };
    const dependencies = emptyDependencies(candidate);
    dependencies.tickets.push({
        id: 2005,
        emailId: 202,
        category: null,
        priority: 'normal',
        assignedTo: null,
        status: 'closed',
        receivedAt: new Date(),
        assignedAt: null,
        resolvedAt: null,
        closedAt: new Date(),
        responseTime: null,
        resolutionTime: null,
        notes: null,
    });
    dependencies.processingEvents.push({
        id: 2006,
        emailId: 999,
        ticketId: 2005,
        eventType: 'handled_inferred',
    });

    const blocked = evaluateCandidateDependencies(candidate, dependencies);
    assert.ok(blocked.blockerIds.includes('INCONSISTENT_TICKET_EVENT'));
    assert.deepEqual(blocked.rows.processingEvents, []);
});

test('incoming terminal state requires canonical state to be equally strong or stronger', () => {
    const candidate = {
        ...terminalIncomingCandidate({
            canonical: { status: 'pending', handlingStatus: null, isReplied: false },
        }),
        duplicateEmailId: 202,
        canonicalEmailId: 101,
    };
    const dependencies = emptyDependencies(candidate);
    dependencies.tickets.push(redundantTerminalTicket());
    dependencies.processingEvents.push({ id: 2, emailId: 202, ticketId: 2005, eventType: 'handled_inferred' });

    const blocked = evaluateCandidateDependencies(candidate, dependencies);
    assert.ok(blocked.blockerIds.includes('CANONICAL_NOT_TERMINAL'));
});

test('outbound attempt references block either reconciliation channel', () => {
    const candidate = { ...terminalIncomingCandidate(), duplicateEmailId: 202, canonicalEmailId: 101 };
    const dependencies = emptyDependencies(candidate);
    dependencies.outboundSendAttempts.push({ id: 'attempt-1', sourceEmailId: 202, outgoingEmailId: null });
    const blocked = evaluateCandidateDependencies(candidate, dependencies);
    assert.ok(blocked.blockerIds.includes('OUTBOUND_SEND_ATTEMPT_REFERENCE'));

    const outgoingBlocked = evaluateCandidateDependencies(
        outgoingCandidate({ duplicateEmailId: 302, canonicalEmailId: 301 }),
        {
            ...emptyDependencies(),
            outboundSendAttempts: [{ id: 'attempt-2', sourceEmailId: null, outgoingEmailId: 302 }],
        },
    );
    assert.ok(outgoingBlocked.blockerIds.includes('OUTBOUND_SEND_ATTEMPT_REFERENCE'));
});

test('outgoing dependency blockers stay isolated when another candidate owns the dependency', () => {
    const first = outgoingCandidate({
        duplicateEmailId: 302,
        canonicalEmailId: 301,
        knownClaim: { id: 'claim-302', emailId: 302 },
        duplicate: { id: 302 },
    });
    const second = outgoingCandidate({
        duplicateEmailId: 402,
        canonicalEmailId: 401,
        knownClaim: { id: 'claim-402', emailId: 402 },
        duplicate: { id: 402 },
    });
    const dependencies = emptyDependencies(first);
    dependencies.claims = [first.knownClaim, second.knownClaim];
    dependencies.tickets.push({ id: 2402, emailId: second.duplicateEmailId });
    dependencies.processingEvents.push({
        id: 3402,
        emailId: second.duplicateEmailId,
        ticketId: 2402,
        eventType: 'handled_inferred',
    });
    dependencies.qualityCases.push({ id: 4402, targetEmailId: second.duplicateEmailId, targetTicketId: null });

    const firstResult = evaluateCandidateDependencies(first, dependencies);
    assert.deepEqual(firstResult.blockerIds, []);
    assert.deepEqual(firstResult.rows.tickets, []);
    assert.deepEqual(firstResult.rows.processingEvents, []);
    assert.deepEqual(firstResult.rows.qualityCases, []);

    const secondResult = evaluateCandidateDependencies(second, dependencies);
    assert.ok(secondResult.blockerIds.includes('TICKET_REFERENCE'));
    assert.ok(secondResult.blockerIds.includes('PROCESSING_EVENT_REFERENCE'));
    assert.ok(secondResult.blockerIds.includes('QUALITY_REVIEW'));
});

test('any duplicate-side human state blocks automatic reconciliation', () => {
    const pristine = baseCandidate().duplicate;
    assert.deepEqual(duplicateEmailBehaviorBlockers(pristine), []);
    assert.ok(duplicateEmailBehaviorBlockers({ ...pristine, assignedTo: 7 }).includes('EMAIL_ASSIGNED'));
    assert.ok(duplicateEmailBehaviorBlockers({ ...pristine, notes: 'note' }).includes('EMAIL_NOTES'));
    assert.ok(duplicateEmailBehaviorBlockers({ ...pristine, replyTo: 1 }).includes('EMAIL_REPLY_TO'));
    assert.ok(duplicateEmailBehaviorBlockers({ ...pristine, sentAt: new Date() }).includes('EMAIL_OUTBOUND_BEHAVIOR'));
    assert.ok(duplicateEmailBehaviorBlockers({
        ...pristine,
        spamAnalyzed: true,
    }).includes('EMAIL_SPAM_ANALYSIS'));
    assert.ok(duplicateEmailBehaviorBlockers({
        ...pristine,
        spamAnalysisResult: { isLegitimate: false },
    }).includes('EMAIL_SPAM_ANALYSIS'));
    assert.ok(duplicateEmailBehaviorBlockers({
        ...pristine,
        disputeInfo: { hasDispute: false },
    }).includes('EMAIL_DISPUTE_INFO'));
});
