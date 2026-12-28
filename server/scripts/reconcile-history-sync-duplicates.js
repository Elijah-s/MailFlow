#!/usr/bin/env node

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { resolveStoredPath } = require('../services/imapAttachmentStaging');
const { SENT_FOLDERS, isSentFolder } = require('../utils/sentFolders');

const UPLOADS_DIR = process.env.MAIL_TEST_UPLOADS || path.join(__dirname, '..', 'uploads');
const FIVE_MINUTES_MS = 5 * 60 * 1000;
// Compatibility cutoff for historical rows ingested before full multi-recipient (to/cc/bcc) capture.
// Override via IMAP_LEGACY_RECIPIENT_CUTOFF (ISO-8601 timestamp) when needed.
const DEFAULT_LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS = Date.parse('2026-04-01T00:00:00Z');
const parsedLegacyRecipientCutoff = process.env.IMAP_LEGACY_RECIPIENT_CUTOFF
    ? Date.parse(process.env.IMAP_LEGACY_RECIPIENT_CUTOFF)
    : Number.NaN;
const LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS = Number.isFinite(parsedLegacyRecipientCutoff)
    ? parsedLegacyRecipientCutoff
    : DEFAULT_LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS;
const TERMINAL_TRANSLATION_STATUSES = new Set(['succeeded', 'failed']);
const TERMINAL_REPLY_HANDLING_RANKS = Object.freeze({
    on_hold: 1,
    replied_followup: 2,
    replied_closed: 3,
});
const TERMINAL_EMAIL_STATUSES = new Set(['resolved', 'closed', 'completed', 'ignored']);
const TERMINAL_TICKET_STATUSES = new Set(['resolved', 'closed']);
const INCOMING_HISTORICAL_CHANNEL = 'incoming_historical';
const OUTGOING_SENT_COPY_CHANNEL = 'outgoing_sent_copy';
const RECONCILIATION_LOCK_NAME = 'mailflow:history-sync-duplicate-reconciliation:v1';

const DIRECT_EMAIL_REFERENCE_POLICIES = Object.freeze([
    { tableName: 'Emails', columnName: 'replyTo', policyId: 'BLOCK_REPLY' },
    { tableName: 'EmailImapUidClaims', columnName: 'emailId', policyId: 'REPARENT_KNOWN_CLAIM' },
    { tableName: 'BotNotificationIngressFacts', columnName: 'emailId', policyId: 'DELETE_HISTORICAL_INGRESS' },
    { tableName: 'BotNotificationEvents', columnName: 'emailId', policyId: 'BLOCK_BOT_NOTIFICATION' },
    { tableName: 'SenderNotes', columnName: 'sourceEmailId', policyId: 'BLOCK_NOTE' },
    { tableName: 'DraftReplies', columnName: 'emailId', policyId: 'BLOCK_DRAFT' },
    { tableName: 'TranslationCaches', columnName: 'emailId', policyId: 'DELETE_CACHE' },
    { tableName: 'ThreadSummaryCaches', columnName: 'seedEmailId', policyId: 'DELETE_CACHE' },
    { tableName: 'TranslationJobs', columnName: 'emailId', policyId: 'DELETE_TERMINAL_JOB' },
    { tableName: 'EmailTickets', columnName: 'emailId', policyId: 'DELETE_EMPTY_TICKET' },
    { tableName: 'EmailProcessingEvents', columnName: 'emailId', policyId: 'DELETE_HANDLED_INFERRED' },
    { tableName: 'DisputeQueryLogs', columnName: 'emailId', policyId: 'DELETE_DERIVED_LOG' },
    { tableName: 'QualityReviewCases', columnName: 'targetEmailId', policyId: 'BLOCK_QUALITY_REVIEW' },
    { tableName: 'TokenUsageLogs', columnName: 'emailId', policyId: 'REPARENT_TOKEN_USAGE' },
    { tableName: 'OutboundSendAttempts', columnName: 'sourceEmailId', policyId: 'BLOCK_OUTBOUND_SEND_ATTEMPT' },
    { tableName: 'OutboundSendAttempts', columnName: 'outgoingEmailId', policyId: 'BLOCK_OUTBOUND_SEND_ATTEMPT' },
    { tableName: 'KnowledgeConversations', columnName: 'emailId', policyId: 'INVALIDATE_KNOWLEDGE' },
    { tableName: 'KnowledgeConversationHeads', columnName: 'emailId', policyId: 'REMOVE_KNOWLEDGE_HEAD' },
]);

const JSON_EMAIL_REFERENCE_POLICIES = Object.freeze([
    { tableName: 'QualityReviewCases', columnName: 'contextEmailIds', policyId: 'BLOCK_JSON_REFERENCE' },
    ...[
        ['KnowledgeBindings', 'knowledgeBaseIds'],
        ['KnowledgeOperations', 'payloadJson'], ['KnowledgeConversations', 'sessionAdmissionJson'],
        ['KnowledgeConversations', 'sessionAdmissionPreimageJson'], ['KnowledgeTurns', 'referencesJson'],
        ['KnowledgeTurns', 'evidenceJson'], ['KnowledgeTurns', 'usageJson'], ['KnowledgeTurns', 'runAdmissionJson'],
        ['KnowledgeTurns', 'runAdmissionPreimageJson'], ['KnowledgePolishes', 'differencesJson'],
        ['KnowledgePolishes', 'usageJson'], ['KnowledgeCleanupJobs', 'runIds'], ['KnowledgeIdentitySyncJobs', 'projectionJson'],
    ].map(([tableName, columnName]) => ({ tableName, columnName, policyId: 'INVALIDATE_KNOWLEDGE' })),
]);

const REQUIRED_TABLE_COLUMNS = Object.freeze({
    Emails: [
        'id', 'messageId', 'accountId', 'from', 'to', 'cc', 'bcc', 'recipientInfoIncomplete',
        'recipientInfoReason', 'subject', 'body', 'htmlBody', 'receivedAt',
        'hasAttachment', 'attachments', 'status', 'category', 'handlingStatus', 'isReplied',
        'isForwarded', 'assignedTo', 'replyTo', 'sentBy', 'sentAt', 'notes', 'direction',
        'spamAnalyzed', 'spamAnalysisResult', 'disputeInfo', 'createdAt',
    ],
    EmailImapUidClaims: [
        'id', 'accountId', 'folder', 'mailboxFingerprint', 'uidValidity', 'uidValidityKnown',
        'imapUid', 'emailId', 'updatedAt',
    ],
    BotNotificationIngressFacts: ['emailId', 'notificationEligibility'],
    BotNotificationEvents: ['id', 'emailId'],
    SenderNotes: ['id', 'sourceEmailId'],
    DraftReplies: ['id', 'emailId'],
    TranslationCaches: ['id', 'emailId'],
    ThreadSummaryCaches: ['id', 'seedEmailId'],
    TranslationJobs: ['id', 'emailId', 'status'],
    EmailTickets: [
        'id', 'emailId', 'category', 'priority', 'assignedTo', 'status', 'receivedAt',
        'assignedAt', 'resolvedAt', 'closedAt', 'responseTime', 'resolutionTime', 'notes',
    ],
    EmailTicketAssignments: ['id', 'ticketId'],
    EmailProcessingEvents: ['id', 'emailId', 'ticketId', 'eventType'],
    DisputeQueryLogs: ['id', 'emailId'],
    QualityReviewCases: ['id', 'targetEmailId', 'targetTicketId', 'contextEmailIds'],
    TokenUsageLogs: ['id', 'emailId', 'updatedAt'],
    OutboundSendAttempts: ['id', 'sourceEmailId', 'outgoingEmailId'],
    KnowledgeConversations: ['id', 'emailId', 'userId', 'generation', 'lifecycleEpoch', 'invalidatedAt', 'bodyCleared'],
    KnowledgeConversationHeads: ['userId', 'emailId', 'conversationId', 'generation'],
});

const VALUE_ARGUMENTS = Object.freeze(new Map([
    ['created-after', 'createdAfter'],
    ['created-before', 'createdBefore'],
    ['received-before', 'receivedBefore'],
    ['backup-confirmed', 'backupConfirmed'],
    ['expected-candidate-count', 'expectedCandidateCount'],
    ['expected-classification-conflict-count', 'expectedClassificationConflictCount'],
    ['expected-incoming-candidate-count', 'expectedIncomingCandidateCount'],
    ['expected-incoming-delete-count', 'expectedIncomingDeleteCount'],
    ['expected-outgoing-candidate-count', 'expectedOutgoingCandidateCount'],
    ['expected-outgoing-delete-count', 'expectedOutgoingDeleteCount'],
    ['expected-plan-digest', 'expectedPlanDigest'],
    ['expected-operation-counts-digest', 'expectedOperationCountsDigest'],
    ['max-delete-count', 'maxDeleteCount'],
]));

class ReconciliationError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'ReconciliationError';
        this.code = code;
    }
}

function fail(code, message) {
    throw new ReconciliationError(code, message);
}

function quoteIdent(value) {
    const text = String(value || '');
    if (!text) fail('EMPTY_IDENTIFIER', 'Identifier cannot be empty');
    return `"${text.replace(/"/g, '""')}"`;
}

function normalizeTimestamp(value, argumentName) {
    if (typeof value !== 'string' || value.trim() === '') {
        fail('MISSING_TIME_BOUND', `Missing --${argumentName}=<timestamp>`);
    }
    const millis = Date.parse(value);
    if (!Number.isFinite(millis)) {
        fail('INVALID_TIME_BOUND', `Invalid --${argumentName}=<timestamp>`);
    }
    return new Date(millis).toISOString();
}

function parseCount(value, argumentName) {
    if (!/^\d+$/.test(String(value || ''))) {
        fail('INVALID_COUNT_ARGUMENT', `Invalid --${argumentName}=<non-negative-integer>`);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        fail('INVALID_COUNT_ARGUMENT', `Invalid --${argumentName}=<non-negative-integer>`);
    }
    return parsed;
}

function parseArgs(argv = process.argv.slice(2), env = process.env) {
    const parsed = {
        apply: false,
        help: false,
        createdAfter: null,
        createdBefore: null,
        receivedBefore: null,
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
        nodeEnv: env.NODE_ENV || 'development',
    };
    const seen = new Set();

    for (const argument of argv) {
        if (argument === '--apply' || argument === '--help') {
            const key = argument.slice(2);
            if (seen.has(key)) fail('DUPLICATE_ARGUMENT', `Duplicate ${argument}`);
            seen.add(key);
            parsed[key] = true;
            continue;
        }

        const match = String(argument).match(/^--([a-z0-9-]+)=(.*)$/);
        if (!match || !VALUE_ARGUMENTS.has(match[1])) {
            fail('UNKNOWN_ARGUMENT', 'Unknown reconciliation argument');
        }
        if (seen.has(match[1])) fail('DUPLICATE_ARGUMENT', `Duplicate --${match[1]}`);
        seen.add(match[1]);
        parsed[VALUE_ARGUMENTS.get(match[1])] = match[2];
    }

    if (parsed.help) return parsed;

    parsed.createdAfter = normalizeTimestamp(parsed.createdAfter, 'created-after');
    parsed.createdBefore = normalizeTimestamp(parsed.createdBefore, 'created-before');
    parsed.receivedBefore = normalizeTimestamp(parsed.receivedBefore, 'received-before');

    if (Date.parse(parsed.createdAfter) >= Date.parse(parsed.createdBefore)) {
        fail('INVALID_CREATED_WINDOW', '--created-after must be earlier than --created-before');
    }
    if (Date.parse(parsed.receivedBefore) > Date.parse(parsed.createdAfter)) {
        fail('UNSAFE_RECEIVED_WINDOW', '--received-before must not be later than --created-after');
    }

    if (parsed.expectedCandidateCount !== null) {
        parsed.expectedCandidateCount = parseCount(parsed.expectedCandidateCount, 'expected-candidate-count');
    }
    if (parsed.expectedClassificationConflictCount !== null) {
        parsed.expectedClassificationConflictCount = parseCount(
            parsed.expectedClassificationConflictCount,
            'expected-classification-conflict-count',
        );
    }
    for (const [optionName, argumentName] of [
        ['expectedIncomingCandidateCount', 'expected-incoming-candidate-count'],
        ['expectedIncomingDeleteCount', 'expected-incoming-delete-count'],
        ['expectedOutgoingCandidateCount', 'expected-outgoing-candidate-count'],
        ['expectedOutgoingDeleteCount', 'expected-outgoing-delete-count'],
    ]) {
        if (parsed[optionName] !== null) parsed[optionName] = parseCount(parsed[optionName], argumentName);
    }
    if (parsed.maxDeleteCount !== null) {
        parsed.maxDeleteCount = parseCount(parsed.maxDeleteCount, 'max-delete-count');
    }
    for (const [optionName, argumentName] of [
        ['expectedPlanDigest', 'expected-plan-digest'],
        ['expectedOperationCountsDigest', 'expected-operation-counts-digest'],
    ]) {
        if (parsed[optionName] === null) continue;
        const digest = String(parsed[optionName]).trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(digest)) {
            fail('INVALID_DIGEST_ARGUMENT', `Invalid --${argumentName}=<sha256>`);
        }
        parsed[optionName] = digest;
    }

    return parsed;
}

function assertApplyAllowed(plan, options) {
    if (!options.apply) return true;

    if (!String(options.backupConfirmed || '').trim()) {
        fail('BACKUP_CONFIRMATION_REQUIRED', 'Refusing apply without --backup-confirmed=<backup-id>');
    }
    if (!Number.isSafeInteger(options.expectedCandidateCount) || options.expectedCandidateCount < 0) {
        fail('EXPECTED_CANDIDATE_COUNT_REQUIRED', 'Refusing apply without --expected-candidate-count=<count>');
    }
    if (!Number.isSafeInteger(options.maxDeleteCount) || options.maxDeleteCount < 0) {
        fail('MAX_DELETE_COUNT_REQUIRED', 'Refusing apply without --max-delete-count=<count>');
    }
    if ((plan.schemaErrorIds || []).length > 0) {
        fail('SCHEMA_REFERENCE_POLICY_BLOCKED', 'Schema reference policy blocks apply');
    }
    if ((plan.globalBlockerIds || []).length > 0) {
        fail('GLOBAL_REFERENCE_BLOCKED', 'A global reference gate blocks apply');
    }
    if (plan.candidateCount !== options.expectedCandidateCount) {
        fail(
            'CANDIDATE_COUNT_MISMATCH',
            `Candidate count ${plan.candidateCount} does not equal --expected-candidate-count=${options.expectedCandidateCount}`,
        );
    }
    if (plan.deleteCount !== options.maxDeleteCount) {
        fail(
            'DELETE_COUNT_MISMATCH',
            `Delete count ${plan.deleteCount} does not equal --max-delete-count=${options.maxDeleteCount}`,
        );
    }
    if (plan.deleteCount !== (plan.repairableCandidates || []).length) {
        fail('PLAN_COUNT_INCONSISTENT', 'Repair plan delete count is inconsistent');
    }
    if (
        !Number.isSafeInteger(options.expectedClassificationConflictCount)
        || options.expectedClassificationConflictCount < 0
    ) {
        fail(
            'EXPECTED_CLASSIFICATION_CONFLICT_COUNT_REQUIRED',
            'Refusing apply without --expected-classification-conflict-count=<count>',
        );
    }
    if (plan.classificationConflictCount !== options.expectedClassificationConflictCount) {
        fail(
            'CLASSIFICATION_CONFLICT_COUNT_MISMATCH',
            `Classification conflict count ${plan.classificationConflictCount} `
                + `does not equal --expected-classification-conflict-count=${options.expectedClassificationConflictCount}`,
        );
    }
    const channelGates = [
        {
            channelId: INCOMING_HISTORICAL_CHANNEL,
            label: 'incoming',
            candidateOption: options.expectedIncomingCandidateCount,
            deleteOption: options.expectedIncomingDeleteCount,
        },
        {
            channelId: OUTGOING_SENT_COPY_CHANNEL,
            label: 'outgoing',
            candidateOption: options.expectedOutgoingCandidateCount,
            deleteOption: options.expectedOutgoingDeleteCount,
        },
    ];
    for (const gate of channelGates) {
        if (!Number.isSafeInteger(gate.candidateOption) || gate.candidateOption < 0) {
            fail(
                `EXPECTED_${gate.label.toUpperCase()}_CANDIDATE_COUNT_REQUIRED`,
                `Refusing apply without --expected-${gate.label}-candidate-count=<count>`,
            );
        }
        if (!Number.isSafeInteger(gate.deleteOption) || gate.deleteOption < 0) {
            fail(
                `EXPECTED_${gate.label.toUpperCase()}_DELETE_COUNT_REQUIRED`,
                `Refusing apply without --expected-${gate.label}-delete-count=<count>`,
            );
        }
        const channel = plan.channels?.[gate.channelId];
        if (!channel) fail('CHANNEL_COUNT_GATE_UNAVAILABLE', `Missing ${gate.channelId} plan counts`);
        if (channel.candidateCount !== gate.candidateOption) {
            fail(
                `${gate.label.toUpperCase()}_CANDIDATE_COUNT_MISMATCH`,
                `${gate.label} candidate count ${channel.candidateCount} does not equal `
                    + `--expected-${gate.label}-candidate-count=${gate.candidateOption}`,
            );
        }
        if (channel.deleteCount !== gate.deleteOption) {
            fail(
                `${gate.label.toUpperCase()}_DELETE_COUNT_MISMATCH`,
                `${gate.label} delete count ${channel.deleteCount} does not equal `
                    + `--expected-${gate.label}-delete-count=${gate.deleteOption}`,
            );
        }
    }
    if (!/^[a-f0-9]{64}$/.test(String(options.expectedOperationCountsDigest || '').toLowerCase())) {
        fail(
            'EXPECTED_OPERATION_COUNTS_DIGEST_REQUIRED',
            'Refusing apply without --expected-operation-counts-digest=<sha256>',
        );
    }
    const actualOperationCountsDigest = buildOperationCountsDigest(plan.operationCounts);
    if (actualOperationCountsDigest !== String(options.expectedOperationCountsDigest).toLowerCase()) {
        fail(
            'OPERATION_COUNTS_DIGEST_MISMATCH',
            'Operation counts changed since the reviewed dry-run',
        );
    }
    if (!/^[a-f0-9]{64}$/.test(String(options.expectedPlanDigest || '').toLowerCase())) {
        fail(
            'EXPECTED_PLAN_DIGEST_REQUIRED',
            'Refusing apply without --expected-plan-digest=<sha256>',
        );
    }
    const actualPlanDigest = buildReconciliationPlanDigest(plan);
    if (actualPlanDigest !== String(options.expectedPlanDigest).toLowerCase()) {
        fail('PLAN_DIGEST_MISMATCH', 'Candidate or operation IDs changed since the reviewed dry-run');
    }
    return true;
}

function hasNonEmptyText(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function haveMatchingBodyCarriers(left, right, fields = ['body', 'htmlBody']) {
    let matchingNonEmptyCarriers = 0;
    for (const field of fields) {
        const leftValue = typeof left?.[field] === 'string' ? left[field] : '';
        const rightValue = typeof right?.[field] === 'string' ? right[field] : '';
        const leftPresent = hasNonEmptyText(leftValue);
        const rightPresent = hasNonEmptyText(rightValue);

        if (!leftPresent && !rightPresent) continue;
        if (!leftPresent || !rightPresent || leftValue !== rightValue) return false;
        matchingNonEmptyCarriers += 1;
    }
    return matchingNonEmptyCarriers > 0;
}

function extractRfcMessageIdBase(value) {
    const match = String(value || '').match(/^(<[^>\r\n]+>)(?:#.*)?$/);
    return match ? match[1] : null;
}

function haveMatchingRfcBase(leftMessageId, rightMessageId) {
    const leftBase = extractRfcMessageIdBase(leftMessageId);
    const rightBase = extractRfcMessageIdBase(rightMessageId);
    return Boolean(leftBase && rightBase && leftBase === rightBase);
}

function normalizeRecipientAddresses(value) {
    return [...new Set(String(value || '')
        .split(',')
        .map(address => address.trim().toLowerCase())
        .filter(Boolean))]
        .sort();
}

function haveCompatibleRecipients(canonical, duplicate) {
    const fields = ['to', 'cc', 'bcc'];
    const canonicalByField = fields.map(field => normalizeRecipientAddresses(canonical?.[field]));
    const duplicateByField = fields.map(field => normalizeRecipientAddresses(duplicate?.[field]));
    const exact = canonicalByField.every((addresses, index) => (
        stableStringify(addresses) === stableStringify(duplicateByField[index])
    ));
    if (exact) return true;

    const explicitlyIncomplete = asBoolean(canonical?.recipientInfoIncomplete)
        && canonical?.recipientInfoReason === 'sent_copy_missing_recipients'
        && canonical?.direction === 'outgoing';
    const canonicalCreatedAt = Date.parse(canonical?.createdAt);
    const legacyCapture = Number.isFinite(canonicalCreatedAt)
        && canonicalCreatedAt < LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS;
    if (!explicitlyIncomplete && !legacyCapture) return false;

    if (
        stableStringify(canonicalByField[1]) !== stableStringify(duplicateByField[1])
        || stableStringify(canonicalByField[2]) !== stableStringify(duplicateByField[2])
    ) {
        return false;
    }

    const canonicalTo = new Set(canonicalByField[0]);
    const duplicateTo = new Set(duplicateByField[0]);
    return canonicalTo.size > 0
        && [...canonicalTo].every(address => duplicateTo.has(address));
}

function haveExactMatchingRecipients(canonical, duplicate) {
    return ['to', 'cc', 'bcc'].every(field => (
        stableStringify(normalizeRecipientAddresses(canonical?.[field]))
        === stableStringify(normalizeRecipientAddresses(duplicate?.[field]))
    ));
}

function stableNormalize(value) {
    if (Array.isArray(value)) return value.map(stableNormalize);
    if (value && typeof value === 'object') {
        const normalized = {};
        for (const key of Object.keys(value).sort()) {
            normalized[key] = stableNormalize(value[key]);
        }
        return normalized;
    }
    return value;
}

function stableStringify(value) {
    return JSON.stringify(stableNormalize(value));
}

function digestNormalize(value) {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) {
        return value
            .map(digestNormalize)
            .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    }
    if (value && typeof value === 'object') {
        const normalized = {};
        for (const key of Object.keys(value).sort()) {
            if (value[key] === undefined) continue;
            normalized[key] = digestNormalize(value[key]);
        }
        return normalized;
    }
    return value;
}

function sha256Digest(value) {
    return crypto.createHash('sha256')
        .update(JSON.stringify(digestNormalize(value)))
        .digest('hex');
}

function buildOperationCountsDigest(counts) {
    return sha256Digest(counts || {});
}

function buildReconciliationPlanDigest(plan) {
    return sha256Digest({
        potentialCount: plan.potentialCount,
        candidateCount: plan.candidateCount,
        repairableCount: plan.repairableCount,
        rejectedCount: plan.rejectedCount,
        deleteCount: plan.deleteCount,
        classificationConflictCount: plan.classificationConflictCount,
        channels: plan.channels,
        schemaErrorIds: plan.schemaErrorIds,
        globalBlockerIds: plan.globalBlockerIds,
        operationCounts: plan.operationCounts,
        emailHasImapUid: plan.emailHasImapUid,
        candidates: plan.candidates,
        repairableCandidates: plan.repairableCandidates,
        rejectedCandidates: plan.rejectedCandidates,
        excludedCandidates: plan.excludedCandidates,
    });
}

function parseAttachmentArray(value) {
    if (value === null || value === undefined) return [];
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string' || value.trim() === '') return null;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function normalizeAttachmentMetadata(attachment) {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return null;
    if (typeof attachment.filename !== 'string') return null;
    const size = Number(attachment.size);
    if (!Number.isFinite(size) || size < 0) return null;

    const normalized = {};
    for (const key of Object.keys(attachment).sort()) {
        if (key === 'path' || key === 'sha256' || key === 'cached' || key === 'type') continue;
        if (attachment[key] === undefined) continue;
        normalized[key] = stableNormalize(attachment[key]);
    }
    normalized.filename = attachment.filename;
    normalized.size = size;
    normalized.contentType = String(attachment.contentType ?? attachment.type ?? '');
    return stableNormalize(normalized);
}

function comparableAttachmentMetadata(attachments) {
    const parsed = parseAttachmentArray(attachments);
    if (!parsed) return null;
    const descriptors = [];
    for (const attachment of parsed) {
        const metadata = normalizeAttachmentMetadata(attachment);
        if (!metadata) return null;
        descriptors.push(stableStringify(metadata));
    }
    return descriptors.sort();
}

function attachmentsHaveMatchingMetadata(left, right) {
    const leftDescriptors = comparableAttachmentMetadata(left);
    const rightDescriptors = comparableAttachmentMetadata(right);
    return leftDescriptors !== null
        && rightDescriptors !== null
        && stableStringify(leftDescriptors) === stableStringify(rightDescriptors);
}

function resolveStoredAttachmentPath(value, uploadsDir = UPLOADS_DIR) {
    return resolveStoredPath(value, uploadsDir);
}

async function hashRegularFile(filePath) {
    const resolved = path.resolve(filePath);
    const before = await fs.promises.lstat(resolved);
    if (!before.isFile() || before.isSymbolicLink()) {
        fail('ATTACHMENT_NOT_REGULAR_FILE', 'Attachment is not a regular file');
    }

    const digest = await new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(resolved);
        stream.on('error', reject);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });

    const after = await fs.promises.lstat(resolved);
    if (
        before.dev !== after.dev
        || before.ino !== after.ino
        || before.size !== after.size
        || before.mtimeMs !== after.mtimeMs
    ) {
        fail('ATTACHMENT_CHANGED_DURING_HASH', 'Attachment changed during SHA-256 calculation');
    }
    return { sha256: digest, stat: after };
}

async function buildHashedAttachmentDescriptors(attachments, options = {}) {
    const uploadsDir = options.uploadsDir || UPLOADS_DIR;
    const hashCache = options.hashCache || new Map();
    const parsed = parseAttachmentArray(attachments);
    if (!parsed) return { ok: false, reasonId: 'ATTACHMENT_METADATA_INVALID', descriptors: [] };

    const descriptors = [];
    for (const attachment of parsed) {
        const metadata = normalizeAttachmentMetadata(attachment);
        const filePath = resolveStoredAttachmentPath(attachment?.path, uploadsDir);
        if (!metadata || !filePath) {
            return { ok: false, reasonId: 'ATTACHMENT_FILE_UNVERIFIABLE', descriptors: [] };
        }
        try {
            if (!hashCache.has(filePath)) hashCache.set(filePath, hashRegularFile(filePath));
            const file = await hashCache.get(filePath);
            descriptors.push({
                metadata,
                metadataId: stableStringify(metadata),
                sha256: file.sha256,
                filePath,
                storedPath: String(attachment.path),
            });
        } catch {
            return { ok: false, reasonId: 'ATTACHMENT_FILE_UNVERIFIABLE', descriptors: [] };
        }
    }

    descriptors.sort((left, right) => {
        const leftId = `${left.metadataId}:${left.sha256}:${left.filePath}`;
        const rightId = `${right.metadataId}:${right.sha256}:${right.filePath}`;
        return leftId.localeCompare(rightId);
    });
    return { ok: true, descriptors };
}

function asBoolean(value) {
    return value === true || value === 'true' || value === 't' || value === 1 || value === '1';
}

async function compareAttachmentContent(canonical, duplicate, options = {}) {
    const canonicalHasAttachments = asBoolean(canonical?.hasAttachment);
    const duplicateHasAttachments = asBoolean(duplicate?.hasAttachment);
    if (canonicalHasAttachments !== duplicateHasAttachments) {
        return { matches: false, reasonId: 'ATTACHMENT_METADATA_MISMATCH', duplicateDescriptors: [] };
    }

    const canonicalAttachments = parseAttachmentArray(canonical?.attachments);
    const duplicateAttachments = parseAttachmentArray(duplicate?.attachments);
    if (!canonicalAttachments || !duplicateAttachments) {
        return { matches: false, reasonId: 'ATTACHMENT_METADATA_INVALID', duplicateDescriptors: [] };
    }
    if (!attachmentsHaveMatchingMetadata(canonicalAttachments, duplicateAttachments)) {
        return { matches: false, reasonId: 'ATTACHMENT_METADATA_MISMATCH', duplicateDescriptors: [] };
    }
    if (!canonicalHasAttachments) {
        return canonicalAttachments.length === 0 && duplicateAttachments.length === 0
            ? { matches: true, reasonId: null, duplicateDescriptors: [] }
            : { matches: false, reasonId: 'ATTACHMENT_FLAG_MISMATCH', duplicateDescriptors: [] };
    }
    if (canonicalAttachments.length === 0 || duplicateAttachments.length === 0) {
        return { matches: false, reasonId: 'ATTACHMENT_FILE_UNVERIFIABLE', duplicateDescriptors: [] };
    }

    const hashCache = new Map();
    const canonicalResult = await buildHashedAttachmentDescriptors(canonicalAttachments, {
        ...options,
        hashCache,
    });
    const duplicateResult = await buildHashedAttachmentDescriptors(duplicateAttachments, {
        ...options,
        hashCache,
    });
    if (!canonicalResult.ok || !duplicateResult.ok) {
        return {
            matches: false,
            reasonId: canonicalResult.reasonId || duplicateResult.reasonId || 'ATTACHMENT_FILE_UNVERIFIABLE',
            duplicateDescriptors: [],
        };
    }

    const canonicalIds = canonicalResult.descriptors
        .map(item => `${item.metadataId}:${item.sha256}`)
        .sort();
    const duplicateIds = duplicateResult.descriptors
        .map(item => `${item.metadataId}:${item.sha256}`)
        .sort();
    if (stableStringify(canonicalIds) !== stableStringify(duplicateIds)) {
        return { matches: false, reasonId: 'ATTACHMENT_HASH_MISMATCH', duplicateDescriptors: [] };
    }
    return {
        matches: true,
        reasonId: null,
        duplicateDescriptors: duplicateResult.descriptors,
    };
}

async function compareOutgoingAttachmentContent(canonical, duplicate, options = {}) {
    const canonicalHasAttachments = asBoolean(canonical?.hasAttachment);
    const duplicateHasAttachments = asBoolean(duplicate?.hasAttachment);
    if (canonicalHasAttachments !== duplicateHasAttachments) {
        return { matches: false, reasonId: 'ATTACHMENT_METADATA_MISMATCH', duplicateDescriptors: [] };
    }

    const canonicalAttachments = parseAttachmentArray(canonical?.attachments);
    const duplicateAttachments = parseAttachmentArray(duplicate?.attachments);
    if (!canonicalAttachments || !duplicateAttachments) {
        return { matches: false, reasonId: 'ATTACHMENT_METADATA_INVALID', duplicateDescriptors: [] };
    }
    if (!canonicalHasAttachments) {
        return canonicalAttachments.length === 0 && duplicateAttachments.length === 0
            ? { matches: true, reasonId: null, duplicateDescriptors: [] }
            : { matches: false, reasonId: 'ATTACHMENT_FLAG_MISMATCH', duplicateDescriptors: [] };
    }
    if (canonicalAttachments.length === 0 || canonicalAttachments.length !== duplicateAttachments.length) {
        return { matches: false, reasonId: 'ATTACHMENT_METADATA_MISMATCH', duplicateDescriptors: [] };
    }

    const hashCache = new Map();
    const canonicalResult = await buildHashedAttachmentDescriptors(canonicalAttachments, {
        ...options,
        hashCache,
    });
    const duplicateResult = await buildHashedAttachmentDescriptors(duplicateAttachments, {
        ...options,
        hashCache,
    });
    if (!canonicalResult.ok || !duplicateResult.ok) {
        return {
            matches: false,
            reasonId: canonicalResult.reasonId || duplicateResult.reasonId || 'ATTACHMENT_FILE_UNVERIFIABLE',
            duplicateDescriptors: [],
        };
    }

    const canonicalHashes = canonicalResult.descriptors.map(item => item.sha256).sort();
    const duplicateHashes = duplicateResult.descriptors.map(item => item.sha256).sort();
    if (stableStringify(canonicalHashes) !== stableStringify(duplicateHashes)) {
        return { matches: false, reasonId: 'ATTACHMENT_HASH_MISMATCH', duplicateDescriptors: [] };
    }
    return {
        matches: true,
        reasonId: null,
        duplicateDescriptors: duplicateResult.descriptors,
    };
}

function sameIdentifier(left, right) {
    if (left === null || left === undefined || right === null || right === undefined) return false;
    return String(left) === String(right);
}

function toSafeEmailId(value) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function evaluateCandidateCore(candidate) {
    const reasonIds = new Set();
    const known = candidate.knownClaim || {};
    const unknown = candidate.unknownClaim || {};
    const duplicate = candidate.duplicate || {};
    const canonical = candidate.canonical || {};

    if (!asBoolean(known.uidValidityKnown) || asBoolean(unknown.uidValidityKnown)) {
        reasonIds.add('CLAIM_GENERATION_MISMATCH');
    }
    if (!known.mailboxFingerprint || known.uidValidity === null || known.uidValidity === undefined) {
        reasonIds.add('KNOWN_CLAIM_INCOMPLETE');
    }
    if (
        !sameIdentifier(known.accountId, unknown.accountId)
        || String(known.folder || '') !== String(unknown.folder || '')
        || !sameIdentifier(known.imapUid, unknown.imapUid)
    ) {
        reasonIds.add('CLAIM_SOURCE_MISMATCH');
    }
    if (
        !sameIdentifier(duplicate.accountId, known.accountId)
        || !sameIdentifier(canonical.accountId, unknown.accountId)
        || !sameIdentifier(known.emailId, duplicate.id)
        || !sameIdentifier(unknown.emailId, canonical.id)
        || sameIdentifier(duplicate.id, canonical.id)
    ) {
        reasonIds.add('ACCOUNT_OR_OWNER_MISMATCH');
    }
    const duplicateCreatedAt = Date.parse(duplicate.createdAt);
    const canonicalCreatedAt = Date.parse(canonical.createdAt);
    if (!Number.isFinite(duplicateCreatedAt) || !Number.isFinite(canonicalCreatedAt) || canonicalCreatedAt >= duplicateCreatedAt) {
        reasonIds.add('CANONICAL_NOT_EARLIER');
    }
    if (duplicate.direction !== 'incoming' || canonical.direction !== 'incoming') {
        reasonIds.add('DIRECTION_MISMATCH');
    }
    if (String(duplicate.from ?? '') !== String(canonical.from ?? '')) reasonIds.add('FROM_MISMATCH');
    if (String(duplicate.subject ?? '') !== String(canonical.subject ?? '')) reasonIds.add('SUBJECT_MISMATCH');
    if (!haveCompatibleRecipients(canonical, duplicate)) reasonIds.add('RECIPIENT_MISMATCH');

    const duplicateReceivedAt = Date.parse(duplicate.receivedAt);
    const canonicalReceivedAt = Date.parse(canonical.receivedAt);
    if (
        !Number.isFinite(duplicateReceivedAt)
        || !Number.isFinite(canonicalReceivedAt)
        || Math.abs(duplicateReceivedAt - canonicalReceivedAt) >= FIVE_MINUTES_MS
    ) {
        reasonIds.add('RECEIVED_AT_MISMATCH');
    }
    if (!haveMatchingBodyCarriers(canonical, duplicate)) reasonIds.add('BODY_CARRIER_MISMATCH');
    if (!haveMatchingRfcBase(canonical.messageId, duplicate.messageId)) reasonIds.add('RFC_BASE_MISMATCH');

    const canonicalAttachments = parseAttachmentArray(canonical.attachments);
    const duplicateAttachments = parseAttachmentArray(duplicate.attachments);
    if (
        !canonicalAttachments
        || !duplicateAttachments
        || asBoolean(canonical.hasAttachment) !== asBoolean(duplicate.hasAttachment)
        || !attachmentsHaveMatchingMetadata(canonicalAttachments, duplicateAttachments)
    ) {
        reasonIds.add('ATTACHMENT_METADATA_MISMATCH');
    }

    return { matches: reasonIds.size === 0, reasonIds: [...reasonIds].sort() };
}

function hasNonNullValue(value) {
    return value !== null && value !== undefined;
}

function isCompleteKnownClaim(claim) {
    return asBoolean(claim?.uidValidityKnown)
        && hasNonEmptyText(claim?.mailboxFingerprint)
        && /^\d+$/.test(String(claim?.uidValidity ?? ''))
        && Number(claim?.uidValidity) > 0
        && /^\d+$/.test(String(claim?.imapUid ?? ''))
        && Number(claim?.imapUid) > 0;
}

function isExactOutgoingDerivedMessageId(canonical, duplicate, knownClaim) {
    const base = extractRfcMessageIdBase(canonical?.messageId);
    if (!base || canonical?.messageId !== base) return false;
    if (!isCompleteKnownClaim(knownClaim)) return false;
    const expected = `${base}#${knownClaim.accountId}:${knownClaim.folder}:`
        + `${knownClaim.mailboxFingerprint}:${knownClaim.uidValidity}:${knownClaim.imapUid}`;
    return duplicate?.messageId === expected;
}

function outgoingPureCopyMarkersAreValid(email) {
    return email?.direction === 'outgoing'
        && email?.status === 'pending'
        && !hasNonNullValue(email?.sentBy)
        && !hasNonNullValue(email?.sentAt)
        && !hasNonNullValue(email?.replyTo)
        && !hasNonNullValue(email?.assignedTo)
        && isBlank(email?.notes)
        && isBlank(email?.category)
        && isBlank(email?.handlingStatus)
        && !asBoolean(email?.isReplied)
        && !asBoolean(email?.isForwarded)
        && !asBoolean(email?.spamAnalyzed)
        && email?.spamAnalysisResult === null
        && email?.disputeInfo === null
        && !asBoolean(email?.recipientInfoIncomplete);
}

function evaluateOutgoingSentCopyCore(candidate) {
    const reasonIds = new Set();
    const known = candidate.knownClaim || {};
    const duplicate = candidate.duplicate || {};
    const canonical = candidate.canonical || {};

    if (candidate.channel && candidate.channel !== OUTGOING_SENT_COPY_CHANNEL) {
        reasonIds.add('CHANNEL_MISMATCH');
    }
    if (!isSentFolder(known.folder)) reasonIds.add('NOT_SENT_FOLDER');
    if (candidate.unknownClaim) reasonIds.add('UNEXPECTED_UNKNOWN_CLAIM');
    if (!isCompleteKnownClaim(known)) reasonIds.add('KNOWN_CLAIM_INCOMPLETE');
    if (
        !sameIdentifier(known.accountId, duplicate.accountId)
        || !sameIdentifier(known.emailId, duplicate.id)
        || sameIdentifier(duplicate.id, canonical.id)
        || Number(candidate.canonicalClaimCount || 0) !== 0
    ) reasonIds.add('ACCOUNT_OR_OWNER_MISMATCH');
    if (canonical.direction !== 'outgoing' || duplicate.direction !== 'outgoing') {
        reasonIds.add('DIRECTION_MISMATCH');
    }
    if (!hasNonNullValue(canonical.sentBy) || !Number.isFinite(Number(canonical.sentBy))) {
        reasonIds.add('CANONICAL_NOT_MANUAL_OUTGOING');
    }
    if (!Number.isFinite(Date.parse(canonical.sentAt))) reasonIds.add('CANONICAL_SENT_AT_MISSING');
    if (!outgoingPureCopyMarkersAreValid(duplicate)) reasonIds.add('DUPLICATE_NOT_PURE_IMAP_COPY');
    if (String(duplicate.accountId ?? '') !== String(canonical.accountId ?? '')) {
        reasonIds.add('ACCOUNT_OR_OWNER_MISMATCH');
    }
    if (String(duplicate.from ?? '') !== String(canonical.from ?? '')) reasonIds.add('FROM_MISMATCH');
    if (String(duplicate.subject ?? '') !== String(canonical.subject ?? '')) reasonIds.add('SUBJECT_MISMATCH');
    if (!haveExactMatchingRecipients(canonical, duplicate)) reasonIds.add('RECIPIENT_MISMATCH');
    if (asBoolean(canonical.recipientInfoIncomplete) || asBoolean(duplicate.recipientInfoIncomplete)) {
        reasonIds.add('INCOMPLETE_RECIPIENT_INFO');
    }
    if (!isExactOutgoingDerivedMessageId(canonical, duplicate, known)) {
        reasonIds.add('OUTGOING_DERIVED_ID_MISMATCH');
    }

    const canonicalCreatedAt = Date.parse(canonical.createdAt);
    const duplicateCreatedAt = Date.parse(duplicate.createdAt);
    if (
        !Number.isFinite(canonicalCreatedAt)
        || !Number.isFinite(duplicateCreatedAt)
        || canonicalCreatedAt >= duplicateCreatedAt
    ) reasonIds.add('CANONICAL_NOT_EARLIER');

    const canonicalSentAt = Date.parse(canonical.sentAt);
    const duplicateReceivedAt = Date.parse(duplicate.receivedAt);
    if (
        !Number.isFinite(canonicalSentAt)
        || !Number.isFinite(duplicateReceivedAt)
        || Math.abs(canonicalSentAt - duplicateReceivedAt) >= FIVE_MINUTES_MS
    ) reasonIds.add('SENT_RECEIVED_AT_MISMATCH');

    if (
        hasNonNullValue(canonical.imapUid)
        && !sameIdentifier(canonical.imapUid, known.imapUid)
    ) reasonIds.add('CANONICAL_IMAP_UID_CONFLICT');

    return { matches: reasonIds.size === 0, reasonIds: [...reasonIds].sort() };
}

function normalizeColumnKey(tableName, columnName) {
    return `${String(tableName)}.${String(columnName)}`;
}

function normalizeReferenceName(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isIntegerColumn(row) {
    return ['smallint', 'integer', 'bigint'].includes(String(row.dataType || row.data_type || '').toLowerCase())
        || ['int2', 'int4', 'int8'].includes(String(row.udtName || row.udt_name || '').toLowerCase());
}

function isJsonColumn(row) {
    return ['json', 'jsonb'].includes(String(row.dataType || row.data_type || '').toLowerCase())
        || ['json', 'jsonb'].includes(String(row.udtName || row.udt_name || '').toLowerCase());
}

function isEmailIdLikeColumn(columnName) {
    const normalized = normalizeReferenceName(columnName);
    return normalized === 'replyto' || normalized.includes('emailid');
}

function analyzeSchemaReferences(inventory) {
    const columns = inventory?.columns || [];
    const foreignKeys = inventory?.foreignKeys || [];
    const directPolicyKeys = new Set(DIRECT_EMAIL_REFERENCE_POLICIES.map(
        policy => normalizeColumnKey(policy.tableName, policy.columnName),
    ));
    const jsonPolicyKeys = new Set(JSON_EMAIL_REFERENCE_POLICIES.map(
        policy => normalizeColumnKey(policy.tableName, policy.columnName),
    ));
    const columnKeys = new Set(columns.map(row => normalizeColumnKey(
        row.tableName || row.table_name,
        row.columnName || row.column_name,
    )));
    const tableNames = new Set(columns.map(row => row.tableName || row.table_name));
    const errors = new Set();

    for (const [tableName, requiredColumns] of Object.entries(REQUIRED_TABLE_COLUMNS)) {
        const coreTable = tableName === 'Emails' || tableName === 'EmailImapUidClaims';
        if (!tableNames.has(tableName)) {
            if (coreTable) errors.add(`MISSING_CORE_TABLE:${tableName}`);
            continue;
        }
        for (const columnName of requiredColumns) {
            if (!columnKeys.has(normalizeColumnKey(tableName, columnName))) {
                errors.add(`${coreTable ? 'MISSING_CORE_COLUMN' : 'INCOMPLETE_POLICY_TABLE'}:${tableName}.${columnName}`);
            }
        }
    }

    for (const row of foreignKeys) {
        const targetTable = row.targetTable || row.target_table;
        const targetColumn = row.targetColumn || row.target_column;
        if (targetTable !== 'Emails' || targetColumn !== 'id') continue;
        const sourceTable = row.sourceTable || row.source_table;
        const sourceColumn = row.sourceColumn || row.source_column;
        const key = normalizeColumnKey(sourceTable, sourceColumn);
        if (!directPolicyKeys.has(key)) errors.add(`UNKNOWN_EMAIL_FK:${key}`);
    }

    for (const row of columns) {
        const tableName = row.tableName || row.table_name;
        const columnName = row.columnName || row.column_name;
        const key = normalizeColumnKey(tableName, columnName);
        if (isIntegerColumn(row) && isEmailIdLikeColumn(columnName) && !directPolicyKeys.has(key)) {
            errors.add(`UNKNOWN_EMAIL_ID_COLUMN:${key}`);
        }
        if (isJsonColumn(row) && isEmailIdLikeColumn(columnName) && !jsonPolicyKeys.has(key)) {
            errors.add(`UNKNOWN_JSON_EMAIL_ID_COLUMN:${key}`);
        }
    }

    return {
        errorIds: [...errors].sort(),
        columns,
        foreignKeys,
        columnKeys,
        tableNames,
        jsonColumns: columns.filter(isJsonColumn),
    };
}

function isJsonEmailReferenceKey(key, parentEmailContext = false) {
    const normalized = normalizeReferenceName(key);
    if (normalized === 'replyto') return true;
    if (normalized.includes('email') && (normalized.includes('id') || normalized === 'email')) return true;
    return parentEmailContext && (normalized === 'id' || normalized === 'ids');
}

function numericJsonEmailId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return toSafeEmailId(value);
    return null;
}

function findJsonEmailIdReferences(value, candidateIds, options = {}) {
    const targets = candidateIds instanceof Set ? candidateIds : new Set(candidateIds || []);
    const found = new Set();
    const scanAllNumbers = options.scanAllNumbers === true;

    function visit(current, emailContext) {
        if (Array.isArray(current)) {
            for (const item of current) visit(item, emailContext);
            return;
        }
        if (current && typeof current === 'object') {
            for (const [key, child] of Object.entries(current)) {
                const normalized = normalizeReferenceName(key);
                const nextContext = isJsonEmailReferenceKey(key, emailContext)
                    || (emailContext && (normalized === 'id' || normalized === 'ids'));
                visit(child, nextContext);
            }
            return;
        }
        if (!emailContext && !scanAllNumbers) return;
        const id = numericJsonEmailId(current);
        if (id && targets.has(id)) found.add(id);
    }

    visit(value, isJsonEmailReferenceKey(options.rootKey || ''));
    return [...found].sort((left, right) => left - right);
}

const CANDIDATE_EMAIL_COLUMNS = Object.freeze([
    'id', 'messageId', 'accountId', 'from', 'to', 'cc', 'bcc', 'recipientInfoIncomplete',
    'recipientInfoReason', 'subject', 'body', 'htmlBody', 'receivedAt', 'hasAttachment',
    'attachments', 'status', 'category', 'handlingStatus', 'isReplied', 'isForwarded',
    'assignedTo', 'replyTo', 'sentBy', 'sentAt', 'notes', 'direction', 'spamAnalyzed',
    'spamAnalysisResult', 'disputeInfo', 'createdAt',
]);

function sqlAlias(prefix, columnName) {
    return `${prefix}${columnName[0].toUpperCase()}${columnName.slice(1)}`;
}

function buildClaimSelectSql(tableAlias, prefix) {
    return REQUIRED_TABLE_COLUMNS.EmailImapUidClaims.map(columnName => (
        `${tableAlias}.${quoteIdent(columnName)} AS ${quoteIdent(sqlAlias(prefix, columnName))}`
    )).join(',\n            ');
}

function buildEmailSelectSql(tableAlias, prefix, { includeImapUid = false } = {}) {
    const columns = includeImapUid
        ? [...CANDIDATE_EMAIL_COLUMNS, 'imapUid']
        : CANDIDATE_EMAIL_COLUMNS;
    return columns.map(columnName => (
        `${tableAlias}.${quoteIdent(columnName)} AS ${quoteIdent(sqlAlias(prefix, columnName))}`
    )).join(',\n            ');
}

function buildOutgoingCandidateSql({ lock = false, includeImapUid = false } = {}) {
    return `
        SELECT
            ${buildClaimSelectSql('known_claim', 'knownClaim')},
            ${buildEmailSelectSql('duplicate_email', 'duplicate')},
            ${buildEmailSelectSql('canonical_email', 'canonical', { includeImapUid })}
        FROM "EmailImapUidClaims" AS known_claim
        JOIN "Emails" AS duplicate_email
          ON duplicate_email."id" = known_claim."emailId"
        JOIN "Emails" AS canonical_email
          ON canonical_email."direction" = 'outgoing'
         AND canonical_email."messageId" = substring(duplicate_email."messageId" FROM '^<[^>\\r\\n]+>')
         AND NOT EXISTS (
             SELECT 1
               FROM "EmailImapUidClaims" AS canonical_claim
              WHERE canonical_claim."emailId" = canonical_email."id"
         )
        WHERE known_claim."uidValidityKnown" = TRUE
          AND known_claim."emailId" IS NOT NULL
          AND duplicate_email."direction" = 'outgoing'
          AND LOWER(known_claim."folder") IN (:sentFolders)
          AND duplicate_email."createdAt" >= :createdAfter
          AND duplicate_email."createdAt" < :createdBefore
          AND duplicate_email."receivedAt" < :receivedBefore
        ORDER BY duplicate_email."id" ASC, known_claim."id" ASC, canonical_email."id" ASC
        ${lock ? 'FOR UPDATE OF known_claim, duplicate_email, canonical_email' : ''}
    `.trim();
}

function buildCandidateSql({ lock = false } = {}) {
    return `
        SELECT
            known_claim."id" AS "knownClaimId",
            known_claim."accountId" AS "knownClaimAccountId",
            known_claim."folder" AS "knownClaimFolder",
            known_claim."mailboxFingerprint" AS "knownClaimMailboxFingerprint",
            known_claim."uidValidity" AS "knownClaimUidValidity",
            known_claim."uidValidityKnown" AS "knownClaimUidValidityKnown",
            known_claim."imapUid" AS "knownClaimImapUid",
            known_claim."emailId" AS "knownClaimEmailId",
            unknown_claim."id" AS "unknownClaimId",
            unknown_claim."accountId" AS "unknownClaimAccountId",
            unknown_claim."folder" AS "unknownClaimFolder",
            unknown_claim."mailboxFingerprint" AS "unknownClaimMailboxFingerprint",
            unknown_claim."uidValidity" AS "unknownClaimUidValidity",
            unknown_claim."uidValidityKnown" AS "unknownClaimUidValidityKnown",
            unknown_claim."imapUid" AS "unknownClaimImapUid",
            unknown_claim."emailId" AS "unknownClaimEmailId",
            duplicate_email."id" AS "duplicateId",
            duplicate_email."messageId" AS "duplicateMessageId",
            duplicate_email."accountId" AS "duplicateAccountId",
            duplicate_email."from" AS "duplicateFrom",
            duplicate_email."to" AS "duplicateTo",
            duplicate_email."cc" AS "duplicateCc",
            duplicate_email."bcc" AS "duplicateBcc",
            duplicate_email."recipientInfoIncomplete" AS "duplicateRecipientInfoIncomplete",
            duplicate_email."recipientInfoReason" AS "duplicateRecipientInfoReason",
            duplicate_email."subject" AS "duplicateSubject",
            duplicate_email."body" AS "duplicateBody",
            duplicate_email."htmlBody" AS "duplicateHtmlBody",
            duplicate_email."receivedAt" AS "duplicateReceivedAt",
            duplicate_email."hasAttachment" AS "duplicateHasAttachment",
            duplicate_email."attachments" AS "duplicateAttachments",
            duplicate_email."status" AS "duplicateStatus",
            duplicate_email."category" AS "duplicateCategory",
            duplicate_email."handlingStatus" AS "duplicateHandlingStatus",
            duplicate_email."isReplied" AS "duplicateIsReplied",
            duplicate_email."isForwarded" AS "duplicateIsForwarded",
            duplicate_email."assignedTo" AS "duplicateAssignedTo",
            duplicate_email."replyTo" AS "duplicateReplyTo",
            duplicate_email."sentBy" AS "duplicateSentBy",
            duplicate_email."sentAt" AS "duplicateSentAt",
            duplicate_email."notes" AS "duplicateNotes",
            duplicate_email."direction" AS "duplicateDirection",
            duplicate_email."spamAnalyzed" AS "duplicateSpamAnalyzed",
            duplicate_email."spamAnalysisResult" AS "duplicateSpamAnalysisResult",
            duplicate_email."disputeInfo" AS "duplicateDisputeInfo",
            duplicate_email."createdAt" AS "duplicateCreatedAt",
            canonical_email."id" AS "canonicalId",
            canonical_email."messageId" AS "canonicalMessageId",
            canonical_email."accountId" AS "canonicalAccountId",
            canonical_email."from" AS "canonicalFrom",
            canonical_email."to" AS "canonicalTo",
            canonical_email."cc" AS "canonicalCc",
            canonical_email."bcc" AS "canonicalBcc",
            canonical_email."recipientInfoIncomplete" AS "canonicalRecipientInfoIncomplete",
            canonical_email."recipientInfoReason" AS "canonicalRecipientInfoReason",
            canonical_email."subject" AS "canonicalSubject",
            canonical_email."body" AS "canonicalBody",
            canonical_email."htmlBody" AS "canonicalHtmlBody",
            canonical_email."receivedAt" AS "canonicalReceivedAt",
            canonical_email."hasAttachment" AS "canonicalHasAttachment",
            canonical_email."attachments" AS "canonicalAttachments",
            canonical_email."status" AS "canonicalStatus",
            canonical_email."category" AS "canonicalCategory",
            canonical_email."handlingStatus" AS "canonicalHandlingStatus",
            canonical_email."isReplied" AS "canonicalIsReplied",
            canonical_email."isForwarded" AS "canonicalIsForwarded",
            canonical_email."assignedTo" AS "canonicalAssignedTo",
            canonical_email."replyTo" AS "canonicalReplyTo",
            canonical_email."sentBy" AS "canonicalSentBy",
            canonical_email."sentAt" AS "canonicalSentAt",
            canonical_email."notes" AS "canonicalNotes",
            canonical_email."spamAnalyzed" AS "canonicalSpamAnalyzed",
            canonical_email."spamAnalysisResult" AS "canonicalSpamAnalysisResult",
            canonical_email."disputeInfo" AS "canonicalDisputeInfo",
            canonical_email."direction" AS "canonicalDirection",
            canonical_email."createdAt" AS "canonicalCreatedAt"
        FROM "EmailImapUidClaims" AS known_claim
        JOIN "EmailImapUidClaims" AS unknown_claim
          ON unknown_claim."accountId" = known_claim."accountId"
         AND unknown_claim."folder" = known_claim."folder"
         AND unknown_claim."imapUid" = known_claim."imapUid"
         AND unknown_claim."uidValidityKnown" = FALSE
         AND unknown_claim."emailId" IS NOT NULL
        JOIN "Emails" AS duplicate_email ON duplicate_email."id" = known_claim."emailId"
        JOIN "Emails" AS canonical_email ON canonical_email."id" = unknown_claim."emailId"
        WHERE known_claim."uidValidityKnown" = TRUE
          AND known_claim."emailId" IS NOT NULL
          AND known_claim."emailId" <> unknown_claim."emailId"
          AND duplicate_email."direction" = 'incoming'
          AND canonical_email."direction" = 'incoming'
          AND duplicate_email."createdAt" >= :createdAfter
          AND duplicate_email."createdAt" < :createdBefore
          AND duplicate_email."receivedAt" < :receivedBefore
        ORDER BY duplicate_email."id" ASC, known_claim."id" ASC
        ${lock ? 'FOR UPDATE OF known_claim, unknown_claim, duplicate_email, canonical_email' : ''}
    `.trim();
}

function emailFromRow(row, prefix) {
    const lower = prefix[0].toLowerCase() + prefix.slice(1);
    return {
        id: row[`${lower}Id`],
        messageId: row[`${lower}MessageId`],
        accountId: row[`${lower}AccountId`],
        from: row[`${lower}From`],
        to: row[`${lower}To`],
        cc: row[`${lower}Cc`],
        bcc: row[`${lower}Bcc`],
        recipientInfoIncomplete: row[`${lower}RecipientInfoIncomplete`],
        recipientInfoReason: row[`${lower}RecipientInfoReason`],
        subject: row[`${lower}Subject`],
        body: row[`${lower}Body`],
        htmlBody: row[`${lower}HtmlBody`],
        receivedAt: row[`${lower}ReceivedAt`],
        hasAttachment: row[`${lower}HasAttachment`],
        attachments: row[`${lower}Attachments`],
        direction: row[`${lower}Direction`],
        createdAt: row[`${lower}CreatedAt`],
        status: row[`${lower}Status`],
        category: row[`${lower}Category`],
        handlingStatus: row[`${lower}HandlingStatus`],
        isReplied: row[`${lower}IsReplied`],
        isForwarded: row[`${lower}IsForwarded`],
        assignedTo: row[`${lower}AssignedTo`],
        replyTo: row[`${lower}ReplyTo`],
        sentBy: row[`${lower}SentBy`],
        sentAt: row[`${lower}SentAt`],
        notes: row[`${lower}Notes`],
        spamAnalyzed: row[`${lower}SpamAnalyzed`],
        spamAnalysisResult: row[`${lower}SpamAnalysisResult`],
        disputeInfo: row[`${lower}DisputeInfo`],
        imapUid: row[`${lower}ImapUid`],
    };
}

function candidateFromRow(row) {
    return {
        channel: INCOMING_HISTORICAL_CHANNEL,
        knownClaim: {
            id: row.knownClaimId,
            accountId: row.knownClaimAccountId,
            folder: row.knownClaimFolder,
            mailboxFingerprint: row.knownClaimMailboxFingerprint,
            uidValidity: row.knownClaimUidValidity,
            uidValidityKnown: row.knownClaimUidValidityKnown,
            imapUid: row.knownClaimImapUid,
            emailId: row.knownClaimEmailId,
        },
        unknownClaim: {
            id: row.unknownClaimId,
            accountId: row.unknownClaimAccountId,
            folder: row.unknownClaimFolder,
            mailboxFingerprint: row.unknownClaimMailboxFingerprint,
            uidValidity: row.unknownClaimUidValidity,
            uidValidityKnown: row.unknownClaimUidValidityKnown,
            imapUid: row.unknownClaimImapUid,
            emailId: row.unknownClaimEmailId,
        },
        duplicate: emailFromRow(row, 'Duplicate'),
        canonical: emailFromRow(row, 'Canonical'),
    };
}

function candidateFromOutgoingRow(row) {
    return {
        channel: OUTGOING_SENT_COPY_CHANNEL,
        knownClaim: {
            id: row.knownClaimId,
            accountId: row.knownClaimAccountId,
            folder: row.knownClaimFolder,
            mailboxFingerprint: row.knownClaimMailboxFingerprint,
            uidValidity: row.knownClaimUidValidity,
            uidValidityKnown: row.knownClaimUidValidityKnown,
            imapUid: row.knownClaimImapUid,
            emailId: row.knownClaimEmailId,
        },
        unknownClaim: null,
        duplicate: emailFromRow(row, 'Duplicate'),
        canonical: emailFromRow(row, 'Canonical'),
        canonicalClaimCount: row.canonicalClaimCount || 0,
    };
}

async function evaluatePotentialRows(rows, options = {}) {
    const channel = options.channel || INCOMING_HISTORICAL_CHANNEL;
    const toCandidate = channel === OUTGOING_SENT_COPY_CHANNEL
        ? candidateFromOutgoingRow
        : candidateFromRow;
    const grouped = new Map();
    for (const row of rows || []) {
        const candidate = toCandidate(row);
        const duplicateId = toSafeEmailId(candidate.duplicate.id);
        if (!duplicateId) continue;
        if (!grouped.has(duplicateId)) grouped.set(duplicateId, []);
        grouped.get(duplicateId).push(candidate);
    }

    const candidates = [];
    const excluded = [];
    for (const [duplicateId, group] of grouped) {
        if (group.length !== 1) {
            excluded.push({
                channel,
                duplicateEmailId: duplicateId,
                canonicalEmailId: null,
                reasonIds: ['AMBIGUOUS_CLAIM_PAIR'],
            });
            continue;
        }
        const candidate = group[0];
        const canonicalId = toSafeEmailId(candidate.canonical.id);
        const core = channel === OUTGOING_SENT_COPY_CHANNEL
            ? evaluateOutgoingSentCopyCore(candidate)
            : evaluateCandidateCore(candidate);
        if (!core.matches) {
            excluded.push({
                channel,
                duplicateEmailId: duplicateId,
                canonicalEmailId: canonicalId,
                reasonIds: core.reasonIds,
            });
            continue;
        }
        const attachments = channel === OUTGOING_SENT_COPY_CHANNEL
            ? await compareOutgoingAttachmentContent(candidate.canonical, candidate.duplicate, options)
            : await compareAttachmentContent(candidate.canonical, candidate.duplicate, options);
        if (!attachments.matches) {
            excluded.push({
                channel,
                duplicateEmailId: duplicateId,
                canonicalEmailId: canonicalId,
                reasonIds: [attachments.reasonId],
            });
            continue;
        }
        candidates.push({
            ...candidate,
            duplicateEmailId: duplicateId,
            canonicalEmailId: canonicalId,
            channel,
            classificationConflict: channel === INCOMING_HISTORICAL_CHANNEL
                && normalizeClassification(candidate.canonical?.category)
                    !== normalizeClassification(candidate.duplicate?.category),
            attachmentCandidates: attachments.duplicateDescriptors,
        });
    }

    const duplicateIds = new Set(candidates.map(item => item.duplicateEmailId));
    const canonicalGroups = new Map();
    for (const candidate of candidates) {
        const canonicalId = String(candidate.canonicalEmailId);
        if (!canonicalGroups.has(canonicalId)) canonicalGroups.set(canonicalId, []);
        canonicalGroups.get(canonicalId).push(candidate);
    }
    const sharedCanonicalIds = new Set([...canonicalGroups.entries()]
        .filter(([, group]) => group.length > 1)
        .map(([canonicalId]) => canonicalId));
    const overlappingIds = new Set(candidates
        .filter(item => duplicateIds.has(item.canonicalEmailId) || sharedCanonicalIds.has(String(item.canonicalEmailId)))
        .flatMap(item => [item.duplicateEmailId, item.canonicalEmailId]));
    if (overlappingIds.size > 0) {
        const kept = [];
        for (const candidate of candidates) {
            if (overlappingIds.has(candidate.duplicateEmailId) || overlappingIds.has(candidate.canonicalEmailId)) {
                excluded.push({
                    channel,
                    duplicateEmailId: candidate.duplicateEmailId,
                    canonicalEmailId: candidate.canonicalEmailId,
                    reasonIds: ['OVERLAPPING_CANDIDATE_TOPOLOGY'],
                });
            } else {
                kept.push(candidate);
            }
        }
        return { candidates: kept, excluded, potentialCount: grouped.size };
    }

    return { candidates, excluded, potentialCount: grouped.size };
}

async function queryRows(db, sql, replacements, transaction) {
    const [rows] = await db.query(sql, { replacements, transaction });
    return Array.isArray(rows) ? rows : [];
}

async function fetchSchemaInventory(db, transaction) {
    const columns = await queryRows(db, `
        SELECT c.table_schema AS "schemaName",
               c.table_name AS "tableName",
               c.column_name AS "columnName",
               c.data_type AS "dataType",
               c.udt_name AS "udtName"
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema
         AND t.table_name = c.table_name
         AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = current_schema()
        ORDER BY c.table_name, c.ordinal_position
    `, {}, transaction);
    const foreignKeys = await queryRows(db, `
        SELECT source_table.relname AS "sourceTable",
               source_column.attname AS "sourceColumn",
               target_table.relname AS "targetTable",
               target_column.attname AS "targetColumn"
        FROM pg_constraint constraint_row
        JOIN pg_class source_table ON source_table.oid = constraint_row.conrelid
        JOIN pg_namespace source_namespace ON source_namespace.oid = source_table.relnamespace
        JOIN pg_class target_table ON target_table.oid = constraint_row.confrelid
        JOIN pg_namespace target_namespace ON target_namespace.oid = target_table.relnamespace
        JOIN LATERAL unnest(constraint_row.conkey) WITH ORDINALITY source_key(attnum, position) ON TRUE
        JOIN LATERAL unnest(constraint_row.confkey) WITH ORDINALITY target_key(attnum, position)
          ON target_key.position = source_key.position
        JOIN pg_attribute source_column
          ON source_column.attrelid = source_table.oid
         AND source_column.attnum = source_key.attnum
        JOIN pg_attribute target_column
          ON target_column.attrelid = target_table.oid
         AND target_column.attnum = target_key.attnum
        WHERE constraint_row.contype = 'f'
          AND source_namespace.nspname = current_schema()
          AND target_namespace.nspname = current_schema()
        ORDER BY source_table.relname, source_column.attname
    `, {}, transaction);
    return { columns, foreignKeys };
}

function tableCanBeQueried(schema, tableName) {
    if (!schema.tableNames.has(tableName)) return false;
    return (REQUIRED_TABLE_COLUMNS[tableName] || []).every(columnName => (
        schema.columnKeys.has(normalizeColumnKey(tableName, columnName))
    ));
}

function selectSql(tableName, columns, whereSql, lock) {
    const selected = columns.map(quoteIdent).join(', ');
    return `SELECT ${selected} FROM ${quoteIdent(tableName)} WHERE ${whereSql}${lock ? ' FOR UPDATE' : ''}`;
}

async function selectIfPresent({ db, schema, tableName, columns, whereSql, replacements, transaction, lock }) {
    if (!tableCanBeQueried(schema, tableName)) return [];
    return queryRows(db, selectSql(tableName, columns, whereSql, lock), replacements, transaction);
}

function inClause(columnName, parameterName = 'duplicateIds') {
    return `${quoteIdent(columnName)} IN (:${parameterName})`;
}

async function loadDependencies(db, schema, candidates, options = {}) {
    const transaction = options.transaction;
    const lock = Boolean(options.lock);
    const duplicateIds = candidates.map(item => item.duplicateEmailId);
    if (duplicateIds.length === 0) return emptyDependencies();
    const replacements = { duplicateIds };

    const dependencies = emptyDependencies();
    dependencies.claims = await selectIfPresent({
        db, schema, tableName: 'EmailImapUidClaims',
        columns: REQUIRED_TABLE_COLUMNS.EmailImapUidClaims,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });
    dependencies.replies = await selectIfPresent({
        db, schema, tableName: 'Emails', columns: ['id', 'replyTo'],
        whereSql: inClause('replyTo'), replacements, transaction, lock,
    });
    dependencies.ingressFacts = await selectIfPresent({
        db, schema, tableName: 'BotNotificationIngressFacts',
        columns: REQUIRED_TABLE_COLUMNS.BotNotificationIngressFacts,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });
    dependencies.botEvents = await selectIfPresent({
        db, schema, tableName: 'BotNotificationEvents', columns: REQUIRED_TABLE_COLUMNS.BotNotificationEvents,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });
    dependencies.senderNotes = await selectIfPresent({
        db, schema, tableName: 'SenderNotes', columns: REQUIRED_TABLE_COLUMNS.SenderNotes,
        whereSql: inClause('sourceEmailId'), replacements, transaction, lock,
    });
    dependencies.draftReplies = await selectIfPresent({
        db, schema, tableName: 'DraftReplies', columns: REQUIRED_TABLE_COLUMNS.DraftReplies,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });
    dependencies.translationCaches = await selectIfPresent({
        db, schema, tableName: 'TranslationCaches', columns: REQUIRED_TABLE_COLUMNS.TranslationCaches,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });
    dependencies.threadSummaryCaches = await selectIfPresent({
        db, schema, tableName: 'ThreadSummaryCaches', columns: REQUIRED_TABLE_COLUMNS.ThreadSummaryCaches,
        whereSql: inClause('seedEmailId'), replacements, transaction, lock,
    });
    dependencies.translationJobs = await selectIfPresent({
        db, schema, tableName: 'TranslationJobs', columns: REQUIRED_TABLE_COLUMNS.TranslationJobs,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });
    dependencies.tickets = await selectIfPresent({
        db, schema, tableName: 'EmailTickets', columns: REQUIRED_TABLE_COLUMNS.EmailTickets,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });

    const ticketIds = dependencies.tickets.map(row => row.id);
    if (ticketIds.length > 0) {
        dependencies.ticketAssignments = await selectIfPresent({
            db, schema, tableName: 'EmailTicketAssignments', columns: REQUIRED_TABLE_COLUMNS.EmailTicketAssignments,
            whereSql: inClause('ticketId', 'ticketIds'), replacements: { ticketIds }, transaction, lock,
        });
    }

    const eventWhere = ticketIds.length > 0
        ? `${inClause('emailId')} OR ${inClause('ticketId', 'ticketIds')}`
        : inClause('emailId');
    dependencies.processingEvents = await selectIfPresent({
        db, schema, tableName: 'EmailProcessingEvents', columns: REQUIRED_TABLE_COLUMNS.EmailProcessingEvents,
        whereSql: `(${eventWhere})`, replacements: { duplicateIds, ticketIds }, transaction, lock,
    });
    dependencies.disputeLogs = await selectIfPresent({
        db, schema, tableName: 'DisputeQueryLogs', columns: REQUIRED_TABLE_COLUMNS.DisputeQueryLogs,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });

    const qualityWhere = ticketIds.length > 0
        ? `${inClause('targetEmailId')} OR ${inClause('targetTicketId', 'ticketIds')}`
        : inClause('targetEmailId');
    dependencies.qualityCases = await selectIfPresent({
        db, schema, tableName: 'QualityReviewCases', columns: REQUIRED_TABLE_COLUMNS.QualityReviewCases,
        whereSql: `(${qualityWhere})`, replacements: { duplicateIds, ticketIds }, transaction, lock,
    });
    dependencies.tokenUsageLogs = await selectIfPresent({
        db, schema, tableName: 'TokenUsageLogs', columns: REQUIRED_TABLE_COLUMNS.TokenUsageLogs,
        whereSql: inClause('emailId'), replacements, transaction, lock,
    });
    dependencies.outboundSendAttempts = await selectIfPresent({
        db, schema, tableName: 'OutboundSendAttempts',
        columns: REQUIRED_TABLE_COLUMNS.OutboundSendAttempts,
        whereSql: `(${inClause('sourceEmailId')} OR ${inClause('outgoingEmailId')})`,
        replacements, transaction, lock,
    });
    for (const [property, tableName] of [['knowledgeConversations', 'KnowledgeConversations'], ['knowledgeHeads', 'KnowledgeConversationHeads']]) {
        dependencies[property] = await selectIfPresent({ db, schema, tableName, columns: REQUIRED_TABLE_COLUMNS[tableName],
            whereSql: inClause('emailId'), replacements, transaction, lock });
    }
    return dependencies;
}

function emptyDependencies() {
    return {
        claims: [], replies: [], ingressFacts: [], botEvents: [], senderNotes: [], draftReplies: [],
        translationCaches: [], threadSummaryCaches: [], translationJobs: [], tickets: [],
        ticketAssignments: [], processingEvents: [], disputeLogs: [], qualityCases: [], tokenUsageLogs: [],
        outboundSendAttempts: [], knowledgeConversations: [], knowledgeHeads: [],
    };
}

function rowMatchesEmail(row, columns, emailId) {
    return columns.some(column => sameIdentifier(row[column], emailId));
}

function isBlank(value) {
    return value === null || value === undefined || String(value).trim() === '';
}

function normalizeClassification(value) {
    return isBlank(value) ? null : String(value).trim();
}

function isEmptyTicket(ticket) {
    return isBlank(ticket.category)
        && (ticket.priority === null || ticket.priority === undefined || ticket.priority === 'normal')
        && (ticket.status === null || ticket.status === undefined || ticket.status === 'open')
        && ticket.assignedTo === null
        && ticket.assignedAt === null
        && ticket.resolvedAt === null
        && ticket.closedAt === null
        && ticket.responseTime === null
        && ticket.resolutionTime === null
        && isBlank(ticket.notes);
}

function isRedundantTerminalTicket(ticket, duplicateCategory = null) {
    const ticketCategory = normalizeClassification(ticket?.category);
    const emailCategory = normalizeClassification(duplicateCategory);
    const categoryIsDerived = ticketCategory === null
        || (emailCategory !== null && ticketCategory === emailCategory);
    return TERMINAL_TICKET_STATUSES.has(String(ticket?.status || '').toLowerCase())
        && categoryIsDerived
        && (ticket.priority === null || ticket.priority === undefined || ticket.priority === 'normal')
        && ticket.assignedTo === null
        && ticket.assignedAt === null
        && ticket.responseTime === null
        && ticket.resolutionTime === null
        && isBlank(ticket.notes);
}

function terminalStateRank(email) {
    const handlingRank = TERMINAL_REPLY_HANDLING_RANKS[String(email?.handlingStatus || '').trim()] || 0;
    const statusRank = TERMINAL_EMAIL_STATUSES.has(String(email?.status || '').toLowerCase()) ? 1 : 0;
    const repliedRank = asBoolean(email?.isReplied) ? 2 : 0;
    return Math.max(handlingRank, statusRank, repliedRank);
}

function duplicateEmailBehaviorBlockers(email, options = {}) {
    const allowTerminalState = options.allowTerminalState === true;
    const blockers = new Set();
    if (email.assignedTo !== null && email.assignedTo !== undefined) blockers.add('EMAIL_ASSIGNED');
    if (!isBlank(email.notes)) blockers.add('EMAIL_NOTES');
    if (email.replyTo !== null && email.replyTo !== undefined) blockers.add('EMAIL_REPLY_TO');
    if (
        email.sentBy !== null && email.sentBy !== undefined
        || email.sentAt !== null && email.sentAt !== undefined
        || asBoolean(email.isForwarded)
    ) blockers.add('EMAIL_OUTBOUND_BEHAVIOR');
    if (!allowTerminalState && asBoolean(email.isReplied)) blockers.add('EMAIL_REPLIED_STATE');
    if (!allowTerminalState && email.status !== 'pending') blockers.add('EMAIL_NON_PENDING_STATE');
    if (
        !isBlank(email.handlingStatus)
        && !(allowTerminalState && terminalStateRank(email) > 0)
    ) blockers.add('EMAIL_HANDLING_STATE');
    if (!allowTerminalState && !isBlank(email.category)) blockers.add('EMAIL_HANDLING_STATE');
    if (asBoolean(email.spamAnalyzed) || email.spamAnalysisResult !== null) {
        blockers.add('EMAIL_SPAM_ANALYSIS');
    }
    if (email.disputeInfo !== null) blockers.add('EMAIL_DISPUTE_INFO');
    return [...blockers];
}

function evaluateOutgoingSentCopyDependencies(candidate, dependencies, jsonReferenceIds) {
    const duplicateId = candidate.duplicateEmailId;
    const blockerIds = new Set();
    const claimRows = rowsForCandidate(dependencies.claims, ['emailId'], duplicateId);
    if (
        claimRows.length !== 1
        || !sameIdentifier(claimRows[0]?.id, candidate.knownClaim.id)
        || !isCompleteKnownClaim(claimRows[0])
    ) blockerIds.add('DUPLICATE_CLAIM_SHAPE');

    const ticketRows = rowsForCandidate(dependencies.tickets, ['emailId'], duplicateId);
    const ticketIds = new Set(ticketRows.map(row => String(row.id)));
    const rowsByEmail = {
        replies: rowsForCandidate(dependencies.replies, ['replyTo'], duplicateId),
        ingressFacts: rowsForCandidate(dependencies.ingressFacts, ['emailId'], duplicateId),
        botEvents: rowsForCandidate(dependencies.botEvents, ['emailId'], duplicateId),
        senderNotes: rowsForCandidate(dependencies.senderNotes, ['sourceEmailId'], duplicateId),
        draftReplies: rowsForCandidate(dependencies.draftReplies, ['emailId'], duplicateId),
        translationCaches: rowsForCandidate(dependencies.translationCaches, ['emailId'], duplicateId),
        threadSummaryCaches: rowsForCandidate(dependencies.threadSummaryCaches, ['seedEmailId'], duplicateId),
        translationJobs: rowsForCandidate(dependencies.translationJobs, ['emailId'], duplicateId),
        tickets: ticketRows,
        disputeLogs: rowsForCandidate(dependencies.disputeLogs, ['emailId'], duplicateId),
        tokenUsageLogs: rowsForCandidate(dependencies.tokenUsageLogs, ['emailId'], duplicateId),
        outboundSendAttempts: rowsForCandidate(
            dependencies.outboundSendAttempts,
            ['sourceEmailId', 'outgoingEmailId'],
            duplicateId,
        ),
    };
    rowsByEmail.ticketAssignments = (dependencies.ticketAssignments || []).filter(row => (
        ticketIds.has(String(row.ticketId))
    ));
    rowsByEmail.processingEvents = (dependencies.processingEvents || []).filter(row => (
        sameIdentifier(row.emailId, duplicateId) || ticketIds.has(String(row.ticketId))
    ));
    rowsByEmail.qualityCases = (dependencies.qualityCases || []).filter(row => (
        sameIdentifier(row.targetEmailId, duplicateId) || ticketIds.has(String(row.targetTicketId))
    ));

    if (rowsByEmail.translationJobs.some(row => !TERMINAL_TRANSLATION_STATUSES.has(String(row.status)))) {
        blockerIds.add('ACTIVE_TRANSLATION_JOB');
    }
    rowsByEmail.translationJobs = rowsByEmail.translationJobs.filter(row => (
        TERMINAL_TRANSLATION_STATUSES.has(String(row.status))
    ));

    const blockingRows = [
        ['replies', 'REPLY_REFERENCE'],
        ['ingressFacts', 'BOT_NOTIFICATION_INGRESS'],
        ['botEvents', 'BOT_NOTIFICATION_EVENT'],
        ['senderNotes', 'SENDER_NOTE'],
        ['draftReplies', 'DRAFT_REPLY'],
        ['tickets', 'TICKET_REFERENCE'],
        ['ticketAssignments', 'TICKET_ASSIGNMENT'],
        ['processingEvents', 'PROCESSING_EVENT_REFERENCE'],
        ['disputeLogs', 'DISPUTE_LOG_REFERENCE'],
        ['qualityCases', 'QUALITY_REVIEW'],
        ['outboundSendAttempts', 'OUTBOUND_SEND_ATTEMPT_REFERENCE'],
    ];
    for (const [key, blockerId] of blockingRows) {
        if (rowsByEmail[key].length > 0) blockerIds.add(blockerId);
    }
    if (jsonReferenceIds.has(duplicateId)) blockerIds.add('JSON_EMAIL_ID_REFERENCE');

    return {
        blockerIds: [...blockerIds].sort(),
        rows: {
            claim: claimRows[0] || null,
            ...rowsByEmail,
        },
    };
}

function evaluateIncomingHistoricalDependencies(candidate, dependencies, jsonReferenceIds) {
    const duplicateId = candidate.duplicateEmailId;
    const blockerIds = new Set(duplicateEmailBehaviorBlockers(candidate.duplicate, {
        allowTerminalState: true,
    }));
    const duplicateRank = terminalStateRank(candidate.duplicate);
    const canonicalRank = terminalStateRank(candidate.canonical);
    if (duplicateRank === 0) blockerIds.add('DUPLICATE_NOT_TERMINAL');
    if (canonicalRank === 0) blockerIds.add('CANONICAL_NOT_TERMINAL');
    if (canonicalRank > 0 && duplicateRank > canonicalRank) {
        blockerIds.add('CANONICAL_TERMINAL_STATE_WEAKER');
    }
    if (
        candidate.classificationConflict
        && normalizeClassification(candidate.canonical?.category) === null
        && normalizeClassification(candidate.duplicate?.category) !== null
    ) blockerIds.add('CANONICAL_CATEGORY_EMPTY');

    const ticketEmailMap = buildTicketEmailMap(dependencies.tickets);
    const ticketRows = rowsForCandidate(dependencies.tickets, ['emailId'], duplicateId);
    const ticketIds = new Set(ticketRows.map(row => String(row.id)));

    const claimRows = rowsForCandidate(dependencies.claims, ['emailId'], duplicateId);
    if (
        claimRows.length !== 1
        || !sameIdentifier(claimRows[0]?.id, candidate.knownClaim.id)
        || !asBoolean(claimRows[0]?.uidValidityKnown)
    ) blockerIds.add('DUPLICATE_CLAIM_SHAPE');

    const ingressRows = rowsForCandidate(dependencies.ingressFacts, ['emailId'], duplicateId);
    if (ingressRows.some(row => row.notificationEligibility !== 'historical')) {
        blockerIds.add('NON_HISTORICAL_INGRESS');
    }
    if (rowsForCandidate(dependencies.botEvents, ['emailId'], duplicateId).length > 0) {
        blockerIds.add('BOT_NOTIFICATION_EVENT');
    }
    if (rowsForCandidate(dependencies.senderNotes, ['sourceEmailId'], duplicateId).length > 0) {
        blockerIds.add('SENDER_NOTE');
    }
    if (rowsForCandidate(dependencies.draftReplies, ['emailId'], duplicateId).length > 0) {
        blockerIds.add('DRAFT_REPLY');
    }

    const translationJobRows = rowsForCandidate(dependencies.translationJobs, ['emailId'], duplicateId);
    if (translationJobRows.some(row => !TERMINAL_TRANSLATION_STATUSES.has(String(row.status)))) {
        blockerIds.add('ACTIVE_TRANSLATION_JOB');
    }
    if (ticketRows.length !== 1) blockerIds.add('MISSING_OR_MULTIPLE_REDUNDANT_TICKETS');
    if (ticketRows.some(ticket => !isRedundantTerminalTicket(ticket, candidate.duplicate?.category))) {
        blockerIds.add('NON_REDUNDANT_TERMINAL_TICKET');
    }

    const assignmentRows = (dependencies.ticketAssignments || []).filter(row => ticketIds.has(String(row.ticketId)));
    if (assignmentRows.length > 0) blockerIds.add('TICKET_ASSIGNMENT');

    const processingRows = (dependencies.processingEvents || []).filter(row => (
        sameIdentifier(row.emailId, duplicateId) || ticketIds.has(String(row.ticketId))
    ));
    if (processingRows.length === 0) blockerIds.add('MISSING_HANDLED_INFERRED_EVENT');
    if (processingRows.some(row => row.eventType !== 'handled_inferred')) {
        blockerIds.add('NON_INFERRED_PROCESSING_EVENT');
    }
    if (processingRows.some(row => (
        !sameIdentifier(row.emailId, duplicateId)
        || (
            row.ticketId !== null
            && row.ticketId !== undefined
            && ticketEmailMap.get(String(row.ticketId)) !== duplicateId
        )
    ))) blockerIds.add('INCONSISTENT_TICKET_EVENT');

    const qualityRows = (dependencies.qualityCases || []).filter(row => (
        sameIdentifier(row.targetEmailId, duplicateId) || ticketIds.has(String(row.targetTicketId))
    ));
    if (qualityRows.length > 0) blockerIds.add('QUALITY_REVIEW');
    if (rowsForCandidate(dependencies.replies, ['replyTo'], duplicateId).length > 0) blockerIds.add('REPLY_REFERENCE');
    if (rowsForCandidate(dependencies.outboundSendAttempts, ['sourceEmailId', 'outgoingEmailId'], duplicateId).length > 0) {
        blockerIds.add('OUTBOUND_SEND_ATTEMPT_REFERENCE');
    }
    if (jsonReferenceIds.has(duplicateId)) blockerIds.add('JSON_EMAIL_ID_REFERENCE');

    return {
        blockerIds: [...blockerIds].sort(),
        rows: {
            claim: claimRows[0] || null,
            ingressFacts: ingressRows.filter(row => row.notificationEligibility === 'historical'),
            translationCaches: rowsForCandidate(dependencies.translationCaches, ['emailId'], duplicateId),
            threadSummaryCaches: rowsForCandidate(dependencies.threadSummaryCaches, ['seedEmailId'], duplicateId),
            translationJobs: translationJobRows.filter(row => TERMINAL_TRANSLATION_STATUSES.has(String(row.status))),
            tickets: ticketRows,
            processingEvents: processingRows.filter(row => (
                sameIdentifier(row.emailId, duplicateId)
                && row.eventType === 'handled_inferred'
            )),
            disputeLogs: rowsForCandidate(dependencies.disputeLogs, ['emailId'], duplicateId),
            tokenUsageLogs: rowsForCandidate(dependencies.tokenUsageLogs, ['emailId'], duplicateId),
        },
    };
}

function buildTicketEmailMap(tickets) {
    return new Map((tickets || []).map(ticket => [String(ticket.id), toSafeEmailId(ticket.emailId)]));
}

function rowsForCandidate(rows, fields, emailId) {
    return (rows || []).filter(row => rowMatchesEmail(row, fields, emailId));
}

function evaluateCandidateDependencies(candidate, dependencies, jsonReferenceIds = new Set()) {
    if (candidate.channel === OUTGOING_SENT_COPY_CHANNEL) {
        return evaluateOutgoingSentCopyDependencies(candidate, dependencies, jsonReferenceIds);
    }
    return evaluateIncomingHistoricalDependencies(candidate, dependencies, jsonReferenceIds);
}

function parseJsonValue(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
        try {
            return JSON.parse(value);
        } catch {
            return null;
        }
    }
    return value;
}

async function scanJsonEmailReferences(db, schema, duplicateIds, options = {}) {
    const found = new Set();
    if (duplicateIds.length === 0) return found;
    const targetIds = new Set(duplicateIds);
    const candidatePattern = `(^|[^0-9])(${duplicateIds.join('|')})([^0-9]|$)`;
    const explicitPolicies = new Map(JSON_EMAIL_REFERENCE_POLICIES.map(policy => [
        normalizeColumnKey(policy.tableName, policy.columnName),
        policy,
    ]));

    for (const column of schema.jsonColumns) {
        const tableName = column.tableName || column.table_name;
        const columnName = column.columnName || column.column_name;
        const policy = explicitPolicies.get(normalizeColumnKey(tableName, columnName));
        if (policy?.policyId === 'INVALIDATE_KNOWLEDGE') continue;
        const lockSql = options.lock ? ' FOR UPDATE' : '';
        const sourceFilter = tableName === 'AuditLogs' && columnName === 'details'
            ? `AND "action" NOT IN ('knowledge.conversation.source', 'knowledge.turn.source', 'knowledge.polish.source') ` : '';
        const sql = `SELECT ${quoteIdent(columnName)} AS "value" FROM ${quoteIdent(tableName)} `
            + `WHERE ${quoteIdent(columnName)} IS NOT NULL `
            + sourceFilter + `AND ${quoteIdent(columnName)}::text ~ :candidatePattern${lockSql}`;
        const rows = await queryRows(db, sql, { candidatePattern }, options.transaction);
        for (const row of rows) {
            const value = parseJsonValue(row.value);
            if (value === null) continue;
            const references = findJsonEmailIdReferences(value, targetIds, {
                rootKey: policy ? columnName : null,
                scanAllNumbers: !policy,
            });
            for (const id of references) found.add(id);
        }
    }
    return found;
}

async function scanUnregisteredIntegerReferences(db, schema, duplicateIds, options = {}) {
    const blockers = new Set();
    if (duplicateIds.length === 0) return blockers;

    const directPolicyKeys = new Set(DIRECT_EMAIL_REFERENCE_POLICIES.map(policy => (
        normalizeColumnKey(policy.tableName, policy.columnName)
    )));
    const foreignKeySources = new Set((schema.foreignKeys || []).map(row => normalizeColumnKey(
        row.sourceTable || row.source_table,
        row.sourceColumn || row.source_column,
    )));

    for (const column of schema.columns || []) {
        if (!isIntegerColumn(column)) continue;
        const tableName = column.tableName || column.table_name;
        const columnName = column.columnName || column.column_name;
        const key = normalizeColumnKey(tableName, columnName);
        if (columnName === 'id' || directPolicyKeys.has(key) || foreignKeySources.has(key)) continue;

        const lockSql = options.lock ? ' FOR UPDATE' : '';
        const rows = await queryRows(db, `
            SELECT ${quoteIdent(columnName)} AS "value"
            FROM ${quoteIdent(tableName)}
            WHERE ${quoteIdent(columnName)} IN (:duplicateIds)
            LIMIT 1${lockSql}
        `, { duplicateIds }, options.transaction);
        if (rows.length > 0) blockers.add(`UNREGISTERED_INTEGER_REFERENCE:${key}`);
    }
    return blockers;
}

function countReasonIds(items) {
    const counts = {};
    for (const item of items || []) {
        for (const reasonId of item.reasonIds || item.blockerIds || []) {
            counts[reasonId] = (counts[reasonId] || 0) + 1;
        }
    }
    return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function operationCounts(repairableCandidates) {
    const counts = {
        reparentKnownClaims: 0,
        reparentOutgoingCanonicalImapUids: 0,
        reparentTokenUsageLogs: 0,
        deleteHistoricalIngressFacts: 0,
        deleteTerminalTranslationJobs: 0,
        deleteTranslationCaches: 0,
        deleteThreadSummaryCaches: 0,
        deleteDisputeLogs: 0,
        deleteHandledInferredEvents: 0,
        deleteEmptyTickets: 0,
        deleteEmails: repairableCandidates.length,
        invalidateKnowledgeConversations: 0,
        removeKnowledgeHeads: 0,
        attachmentPathCandidates: 0,
        byChannel: {
            [INCOMING_HISTORICAL_CHANNEL]: {
                reparentKnownClaims: 0,
                reparentTokenUsageLogs: 0,
                deleteHistoricalIngressFacts: 0,
                deleteTerminalTranslationJobs: 0,
                deleteTranslationCaches: 0,
                deleteThreadSummaryCaches: 0,
                deleteDisputeLogs: 0,
                deleteHandledInferredEvents: 0,
                deleteEmptyTickets: 0,
                deleteEmails: 0,
            },
            [OUTGOING_SENT_COPY_CHANNEL]: {
                reparentKnownClaims: 0,
                reparentOutgoingCanonicalImapUids: 0,
                reparentTokenUsageLogs: 0,
                deleteHistoricalIngressFacts: 0,
                deleteTerminalTranslationJobs: 0,
                deleteTranslationCaches: 0,
                deleteThreadSummaryCaches: 0,
                deleteDisputeLogs: 0,
                deleteHandledInferredEvents: 0,
                deleteEmptyTickets: 0,
                deleteEmails: 0,
            },
        },
    };
    const attachmentPaths = new Set();
    for (const candidate of repairableCandidates) {
        counts.invalidateKnowledgeConversations += (candidate.rows.knowledgeConversations || []).length;
        counts.removeKnowledgeHeads += (candidate.rows.knowledgeHeads || []).length;
        counts.reparentKnownClaims += 1;
        counts.byChannel[candidate.channel].reparentKnownClaims += 1;
        counts.byChannel[candidate.channel].deleteEmails += 1;
        if (
            candidate.channel === OUTGOING_SENT_COPY_CHANNEL
            && !hasNonNullValue(candidate.canonical?.imapUid)
        ) counts.reparentOutgoingCanonicalImapUids += 1;
        if (
            candidate.channel === OUTGOING_SENT_COPY_CHANNEL
            && !hasNonNullValue(candidate.canonical?.imapUid)
        ) counts.byChannel[OUTGOING_SENT_COPY_CHANNEL].reparentOutgoingCanonicalImapUids += 1;
        const channelCounts = counts.byChannel[candidate.channel];
        for (const [countName, rowName] of [
            ['reparentTokenUsageLogs', 'tokenUsageLogs'],
            ['deleteHistoricalIngressFacts', 'ingressFacts'],
            ['deleteTerminalTranslationJobs', 'translationJobs'],
            ['deleteTranslationCaches', 'translationCaches'],
            ['deleteThreadSummaryCaches', 'threadSummaryCaches'],
            ['deleteDisputeLogs', 'disputeLogs'],
            ['deleteHandledInferredEvents', 'processingEvents'],
            ['deleteEmptyTickets', 'tickets'],
        ]) {
            const rowCount = candidate.rows[rowName].length;
            counts[countName] += rowCount;
            channelCounts[countName] += rowCount;
        }
        for (const attachment of candidate.attachmentCandidates) attachmentPaths.add(attachment.filePath);
    }
    counts.attachmentPathCandidates = attachmentPaths.size;
    return counts;
}

function channelPlanSummary(channel, potentialCount, evaluated, repairableCandidates, rejectedCandidates) {
    const candidates = evaluated.candidates.filter(item => item.channel === channel);
    const repairable = repairableCandidates.filter(item => item.channel === channel);
    const rejected = rejectedCandidates.filter(item => item.channel === channel);
    const excluded = evaluated.excluded.filter(item => item.channel === channel);
    return {
        potentialCount,
        candidateCount: candidates.length,
        repairableCount: repairable.length,
        rejectedCount: rejected.length,
        excludedCount: excluded.length,
        deleteCount: repairable.length,
        classificationConflictCount: candidates.filter(item => item.classificationConflict).length,
    };
}

async function buildReconciliationPlan(db, options, queryOptions = {}) {
    const inventory = await fetchSchemaInventory(db, queryOptions.transaction);
    const schema = analyzeSchemaReferences(inventory);
    const missingCoreSchema = schema.errorIds.some(id => id.startsWith('MISSING_CORE_'));
    if (missingCoreSchema) {
        return {
            schemaErrorIds: schema.errorIds,
            globalBlockerIds: [],
            potentialCount: 0,
            candidateCount: 0,
            repairableCount: 0,
            rejectedCount: 0,
            deleteCount: 0,
            classificationConflictCount: 0,
            channels: {
                [INCOMING_HISTORICAL_CHANNEL]: channelPlanSummary(
                    INCOMING_HISTORICAL_CHANNEL,
                    0,
                    { candidates: [], excluded: [] },
                    [],
                    [],
                ),
                [OUTGOING_SENT_COPY_CHANNEL]: channelPlanSummary(
                    OUTGOING_SENT_COPY_CHANNEL,
                    0,
                    { candidates: [], excluded: [] },
                    [],
                    [],
                ),
            },
            candidates: [],
            repairableCandidates: [],
            rejectedCandidates: [],
            excludedCandidates: [],
            operationCounts: operationCounts([]),
            schema,
            emailHasImapUid: false,
        };
    }

    const replacements = {
        createdAfter: options.createdAfter,
        createdBefore: options.createdBefore,
        receivedBefore: options.receivedBefore,
        sentFolders: SENT_FOLDERS.map(folder => folder.toLowerCase()),
    };
    const potentialIncomingRows = await queryRows(db, buildCandidateSql({ lock: queryOptions.lock }), {
        ...replacements,
    }, queryOptions.transaction);
    const emailHasImapUid = schema.columnKeys.has(normalizeColumnKey('Emails', 'imapUid'));
    const potentialOutgoingRows = await queryRows(
        db,
        buildOutgoingCandidateSql({ lock: queryOptions.lock, includeImapUid: emailHasImapUid }),
        replacements,
        queryOptions.transaction,
    );
    const evaluatedIncoming = await evaluatePotentialRows(potentialIncomingRows, {
        channel: INCOMING_HISTORICAL_CHANNEL,
        uploadsDir: queryOptions.uploadsDir || UPLOADS_DIR,
    });
    const evaluatedOutgoing = await evaluatePotentialRows(potentialOutgoingRows, {
        channel: OUTGOING_SENT_COPY_CHANNEL,
        uploadsDir: queryOptions.uploadsDir || UPLOADS_DIR,
    });
    const evaluated = {
        candidates: [...evaluatedIncoming.candidates, ...evaluatedOutgoing.candidates],
        excluded: [...evaluatedIncoming.excluded, ...evaluatedOutgoing.excluded],
        potentialCount: evaluatedIncoming.potentialCount + evaluatedOutgoing.potentialCount,
    };
    const dependencies = await loadDependencies(db, schema, evaluated.candidates, queryOptions);
    const duplicateIds = evaluated.candidates.map(item => item.duplicateEmailId);
    const jsonReferenceIds = await scanJsonEmailReferences(db, schema, duplicateIds, queryOptions);
    const scalarBlockerIds = await scanUnregisteredIntegerReferences(
        db,
        schema,
        duplicateIds,
        queryOptions,
    );

    const repairableCandidates = [];
    const rejectedCandidates = [];
    for (const candidate of evaluated.candidates) {
        const dependencyResult = evaluateCandidateDependencies(candidate, dependencies, jsonReferenceIds);
        const enriched = { ...candidate, rows: { ...dependencyResult.rows,
            knowledgeConversations: rowsForCandidate(dependencies.knowledgeConversations, ['emailId'], candidate.duplicateEmailId),
            knowledgeHeads: rowsForCandidate(dependencies.knowledgeHeads, ['emailId'], candidate.duplicateEmailId) } };
        if (dependencyResult.blockerIds.length > 0) {
            rejectedCandidates.push({
                channel: candidate.channel,
                duplicateEmailId: candidate.duplicateEmailId,
                canonicalEmailId: candidate.canonicalEmailId,
                classificationConflict: candidate.classificationConflict,
                blockerIds: dependencyResult.blockerIds,
            });
        } else {
            repairableCandidates.push(enriched);
        }
    }

    const globalBlockerIds = [
        ...(jsonReferenceIds.size > 0 ? ['JSON_EMAIL_ID_REFERENCE'] : []),
        ...scalarBlockerIds,
    ].sort();
    return {
        schemaErrorIds: schema.errorIds,
        globalBlockerIds,
        potentialCount: evaluated.potentialCount,
        candidateCount: evaluated.candidates.length,
        repairableCount: repairableCandidates.length,
        rejectedCount: rejectedCandidates.length,
        deleteCount: repairableCandidates.length,
        classificationConflictCount: evaluated.candidates.filter(item => item.classificationConflict).length,
        channels: {
            [INCOMING_HISTORICAL_CHANNEL]: channelPlanSummary(
                INCOMING_HISTORICAL_CHANNEL,
                evaluatedIncoming.potentialCount,
                evaluated,
                repairableCandidates,
                rejectedCandidates,
            ),
            [OUTGOING_SENT_COPY_CHANNEL]: channelPlanSummary(
                OUTGOING_SENT_COPY_CHANNEL,
                evaluatedOutgoing.potentialCount,
                evaluated,
                repairableCandidates,
                rejectedCandidates,
            ),
        },
        candidates: evaluated.candidates,
        repairableCandidates,
        rejectedCandidates,
        excludedCandidates: evaluated.excluded,
        operationCounts: operationCounts(repairableCandidates),
        schema,
        emailHasImapUid,
    };
}

function expectedIdSet(rows) {
    return new Set((rows || []).map(row => String(row.id)));
}

function assertReturnedIds(rows, expectedRows, operationId) {
    const actual = expectedIdSet(rows);
    const expected = expectedIdSet(expectedRows);
    if (actual.size !== expected.size || [...expected].some(id => !actual.has(id))) {
        fail('MUTATION_COUNT_MISMATCH', `${operationId} returned an unexpected ID set`);
    }
}

async function deleteRowsById(db, tableName, rows, transaction, extraPredicate = '', extraReplacements = {}) {
    if (!rows || rows.length === 0) return;
    const ids = rows.map(row => row.id);
    const sql = `DELETE FROM ${quoteIdent(tableName)} WHERE "id" IN (:ids)${extraPredicate} RETURNING "id"`;
    const returned = await queryRows(db, sql, { ...extraReplacements, ids }, transaction);
    assertReturnedIds(returned, rows, `DELETE_${tableName}`);
}

async function applyReconciliationPlan(db, plan, transaction) {
    for (const candidate of plan.repairableCandidates) {
        const duplicateId = candidate.duplicateEmailId;
        const canonicalId = candidate.canonicalEmailId;
        const knownClaimId = candidate.knownClaim.id;

        if (candidate.channel === OUTGOING_SENT_COPY_CHANNEL) {
            const canonicalClaims = await queryRows(db, `
                SELECT "id"
                  FROM "EmailImapUidClaims"
                 WHERE "emailId" = :canonicalId
                 FOR UPDATE
            `, { canonicalId }, transaction);
            if (canonicalClaims.length > 0) {
                fail('CANONICAL_CLAIM_CONFLICT', 'Outgoing canonical already owns an IMAP claim');
            }
        }

        const updatedClaims = await queryRows(db, `
            UPDATE "EmailImapUidClaims"
               SET "emailId" = :canonicalId, "updatedAt" = NOW()
             WHERE "id" = :knownClaimId
               AND "emailId" = :duplicateId
               AND "uidValidityKnown" = TRUE
            RETURNING "id"
        `, { canonicalId, knownClaimId, duplicateId }, transaction);
        assertReturnedIds(updatedClaims, [{ id: knownClaimId }], 'REPARENT_KNOWN_CLAIM');

        if (
            candidate.channel === OUTGOING_SENT_COPY_CHANNEL
            && plan.emailHasImapUid
            && !hasNonNullValue(candidate.canonical?.imapUid)
        ) {
            const updatedCanonical = await queryRows(db, `
                UPDATE "Emails"
                   SET "imapUid" = :imapUid
                 WHERE "id" = :canonicalId
                   AND "imapUid" IS NULL
                RETURNING "id"
            `, {
                canonicalId,
                imapUid: candidate.knownClaim.imapUid,
            }, transaction);
            assertReturnedIds(updatedCanonical, [{ id: canonicalId }], 'REPARENT_CANONICAL_IMAP_UID');
        }

        if (candidate.rows.tokenUsageLogs.length > 0) {
            const ids = candidate.rows.tokenUsageLogs.map(row => row.id);
            const updatedUsage = await queryRows(db, `
                UPDATE "TokenUsageLogs"
                   SET "emailId" = :canonicalId, "updatedAt" = NOW()
                 WHERE "id" IN (:ids)
                   AND "emailId" = :duplicateId
                RETURNING "id"
            `, { ids, canonicalId, duplicateId }, transaction);
            assertReturnedIds(updatedUsage, candidate.rows.tokenUsageLogs, 'REPARENT_TOKEN_USAGE');
        }

        await deleteRowsById(db, 'TranslationJobs', candidate.rows.translationJobs, transaction,
            ` AND "status" IN ('succeeded', 'failed')`);
        await deleteRowsById(db, 'TranslationCaches', candidate.rows.translationCaches, transaction);
        await deleteRowsById(db, 'ThreadSummaryCaches', candidate.rows.threadSummaryCaches, transaction);

        if (candidate.channel === OUTGOING_SENT_COPY_CHANNEL) {
            const deletedEmails = await queryRows(db, `
                DELETE FROM "Emails"
                 WHERE "id" = :duplicateId
                   AND "direction" = 'outgoing'
                RETURNING "id"
            `, { duplicateId }, transaction);
            assertReturnedIds(deletedEmails, [{ id: duplicateId }], 'DELETE_OUTGOING_SENT_COPY');
            continue;
        }

        if (candidate.rows.ingressFacts.length > 0) {
            const deletedIngress = await queryRows(db, `
                DELETE FROM "BotNotificationIngressFacts"
                 WHERE "emailId" = :duplicateId
                   AND "notificationEligibility" = 'historical'
                RETURNING "emailId" AS "id"
            `, { duplicateId }, transaction);
            assertReturnedIds(
                deletedIngress,
                candidate.rows.ingressFacts.map(row => ({ id: row.emailId })),
                'DELETE_HISTORICAL_INGRESS',
            );
        }

        await deleteRowsById(db, 'DisputeQueryLogs', candidate.rows.disputeLogs, transaction);
        await deleteRowsById(db, 'EmailProcessingEvents', candidate.rows.processingEvents, transaction,
            ` AND "eventType" = 'handled_inferred' AND "emailId" = :duplicateId`, { duplicateId });
        await deleteRowsById(
            db,
            'EmailTickets',
            candidate.rows.tickets,
            transaction,
            ` AND "emailId" = :duplicateId AND "status" IN ('resolved', 'closed')`,
            { duplicateId },
        );

        const deletedEmails = await queryRows(db, `
            DELETE FROM "Emails"
             WHERE "id" = :duplicateId
            RETURNING "id"
        `, { duplicateId }, transaction);
        assertReturnedIds(deletedEmails, [{ id: duplicateId }], 'DELETE_DUPLICATE_EMAIL');
    }
}

function publicPlan(plan, modeId) {
    return {
        modeId,
        planDigest: buildReconciliationPlanDigest(plan),
        operationCountsDigest: buildOperationCountsDigest(plan.operationCounts),
        potentialCount: plan.potentialCount,
        candidateCount: plan.candidateCount,
        repairableCount: plan.repairableCount,
        rejectedCount: plan.rejectedCount,
        excludedCount: plan.excludedCandidates.length,
        deleteCount: plan.deleteCount,
        classificationConflictCount: plan.classificationConflictCount,
        channels: plan.channels,
        schemaErrorIds: plan.schemaErrorIds,
        globalBlockerIds: plan.globalBlockerIds,
        operationCounts: plan.operationCounts,
        candidateIds: plan.candidates.map(item => ({
            channel: item.channel,
            duplicateEmailId: item.duplicateEmailId,
            canonicalEmailId: item.canonicalEmailId,
            knownClaimId: String(item.knownClaim.id),
            unknownClaimId: item.unknownClaim?.id == null ? null : String(item.unknownClaim.id),
        })),
        repairableIds: plan.repairableCandidates.map(item => ({
            channel: item.channel,
            duplicateEmailId: item.duplicateEmailId,
            canonicalEmailId: item.canonicalEmailId,
        })),
        rejectedIds: plan.rejectedCandidates,
        excludedIds: plan.excludedCandidates,
        rejectedReasonCounts: countReasonIds(plan.rejectedCandidates),
        excludedReasonCounts: countReasonIds(plan.excludedCandidates),
    };
}

function printPlan(plan, modeId) {
    console.log(JSON.stringify(publicPlan(plan, modeId), null, 2));
}

function printUsage() {
    console.log([
        'node server/scripts/reconcile-history-sync-duplicates.js',
        '  --created-after=<timestamp>',
        '  --created-before=<timestamp>',
        '  --received-before=<timestamp>',
        '  [--apply --backup-confirmed=<backup-id>',
        '   --expected-candidate-count=<count>',
        '   --expected-classification-conflict-count=<count>',
        '   --expected-incoming-candidate-count=<count>',
        '   --expected-incoming-delete-count=<count>',
        '   --expected-outgoing-candidate-count=<count>',
        '   --expected-outgoing-delete-count=<count>',
        '   --expected-plan-digest=<sha256>',
        '   --expected-operation-counts-digest=<sha256>',
        '   --max-delete-count=<count>]',
    ].join(' '));
}

function getDefaultDatabase() {
    if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();
    return require('../models').sequelize;
}

async function run(options, db = getDefaultDatabase()) {
    await db.authenticate();
    if (db.getDialect() !== 'postgres') {
        fail('POSTGRES_REQUIRED', 'History duplicate reconciliation requires PostgreSQL');
    }

    if (!options.apply) {
        const plan = await db.transaction({ isolationLevel: 'REPEATABLE READ' }, async transaction => {
            await db.query('SET TRANSACTION READ ONLY', { transaction });
            await db.query("SET LOCAL statement_timeout = '10min'", { transaction });
            return buildReconciliationPlan(db, options, { transaction, lock: false });
        });
        printPlan(plan, 'DRY_RUN');
        return { plan };
    }

    let lockedPlan = null;
    try {
        const { tryAcquireDatabaseMaintenanceLock } = require('../services/databaseMaintenanceLock');
        await db.transaction({ isolationLevel: 'SERIALIZABLE' }, async transaction => {
            await db.query("SET LOCAL lock_timeout = '5s'", { transaction });
            await db.query("SET LOCAL statement_timeout = '10min'", { transaction });
            const maintenanceLock = await tryAcquireDatabaseMaintenanceLock(db, transaction);
            if (!maintenanceLock.acquired) {
                fail(
                    'RUNTIME_DATABASE_LEASE_ACTIVE',
                    'Refusing apply while an application runtime is active',
                );
            }
            await db.query('SELECT pg_advisory_xact_lock(hashtext(:lockName))', {
                replacements: { lockName: RECONCILIATION_LOCK_NAME },
                transaction,
            });
            await db.query('SELECT pg_advisory_xact_lock(7716, 1)', { transaction });
            lockedPlan = await buildReconciliationPlan(db, options, { transaction, lock: true });
            assertApplyAllowed(lockedPlan, options);
            await applyReconciliationPlan(db, lockedPlan, transaction);
        });

        // Attachment files are deliberately retained. Deleting files after the
        // database commit cannot share its transaction and can race a new reference.
        printPlan(lockedPlan, 'APPLIED');
        return { plan: lockedPlan };
    } catch (error) {
        if (lockedPlan) printPlan(lockedPlan, 'APPLY_REFUSED');
        throw error;
    }
}

async function main() {
    const options = parseArgs();
    if (options.help) {
        printUsage();
        return;
    }
    const db = getDefaultDatabase();
    try {
        await run(options, db);
    } finally {
        await db.close();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error(JSON.stringify({
            resultId: 'FAILED',
            errorId: error?.code || 'UNEXPECTED_RECONCILIATION_FAILURE',
        }));
        process.exitCode = 1;
    });
}

module.exports = {
    DIRECT_EMAIL_REFERENCE_POLICIES,
    JSON_EMAIL_REFERENCE_POLICIES,
    REQUIRED_TABLE_COLUMNS,
    ReconciliationError,
    quoteIdent,
    parseArgs,
    assertApplyAllowed,
    printUsage,
    haveMatchingBodyCarriers,
    extractRfcMessageIdBase,
    haveMatchingRfcBase,
    normalizeRecipientAddresses,
    haveCompatibleRecipients,
    haveExactMatchingRecipients,
    buildOperationCountsDigest,
    buildReconciliationPlanDigest,
    parseAttachmentArray,
    normalizeAttachmentMetadata,
    comparableAttachmentMetadata,
    attachmentsHaveMatchingMetadata,
    resolveStoredAttachmentPath,
    hashRegularFile,
    buildHashedAttachmentDescriptors,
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
    candidateFromRow,
    candidateFromOutgoingRow,
    evaluatePotentialRows,
    isEmptyTicket,
    isRedundantTerminalTicket,
    terminalStateRank,
    duplicateEmailBehaviorBlockers,
    evaluateCandidateDependencies,
    publicPlan,
    run,
};
