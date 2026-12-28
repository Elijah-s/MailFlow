'use strict';

const {
    INBOX_FOLDERS,
} = require('../../utils/inScope');
const {
    SOURCE_VALUES,
    WINDOW_KIND_VALUES,
    NOTIFICATION_ELIGIBILITY_VALUES,
} = require('../botNotification/constants');
const {
    parsePositiveInteger,
    EMAIL_IMAP_UID_MAX,
    MAX_QUEUED_NEW_MESSAGES,
} = require('./shared.js');
const crypto = require('crypto');

const SYNC_SOURCE_ALIASES = Object.freeze({
    startup_inbox: 'startup',
    inbox_fallback: 'cron',
});

const LIVE_WINDOW_KINDS = new Set(['live_seq_tail', 'live_uid_tail']);

const INBOX_FOLDER_SET = new Set(INBOX_FOLDERS.map(folder => String(folder).trim().toLowerCase()));

function normalizeIngestSource(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return 'unknown';
    const normalized = SYNC_SOURCE_ALIASES[raw] || raw;
    if (!SOURCE_VALUES.includes(normalized)) {
        throw new Error('BOT_NOTIFICATION_INVALID_INGEST_SOURCE');
    }
    return normalized;
}

function createIngestContext(input = {}) {
    const source = normalizeIngestSource(input.source);
    const windowKind = input.windowKind || 'baseline';
    const notificationEligibility = input.notificationEligibility || 'historical';

    if (!WINDOW_KIND_VALUES.includes(windowKind)) {
        throw new Error('BOT_NOTIFICATION_INVALID_INGEST_WINDOW');
    }
    if (!NOTIFICATION_ELIGIBILITY_VALUES.includes(notificationEligibility)) {
        throw new Error('BOT_NOTIFICATION_INVALID_INGEST_ELIGIBILITY');
    }
    if (notificationEligibility === 'live_new' && !LIVE_WINDOW_KINDS.has(windowKind)) {
        throw new Error('BOT_NOTIFICATION_INVALID_LIVE_INGEST_WINDOW');
    }

    const context = { source, windowKind, notificationEligibility };
    if (windowKind === 'live_uid_tail') {
        const floor = Number.parseInt(String(input.liveUidFloorExclusive ?? ''), 10);
        if (!Number.isFinite(floor) || floor < 0) {
            throw new Error('BOT_NOTIFICATION_INVALID_LIVE_UID_FLOOR');
        }
        context.liveUidFloorExclusive = floor;
    }
    return Object.freeze(context);
}

function createHistoricalIngestContext(source, windowKind) {
    return createIngestContext({
        source,
        windowKind,
        notificationEligibility: 'historical',
    });
}

function createLiveIngestContext(source, windowKind, options = {}) {
    const normalizedSource = normalizeIngestSource(source);
    return createIngestContext({
        source: normalizedSource,
        windowKind,
        notificationEligibility: normalizedSource === 'unknown' ? 'historical' : 'live_new',
        ...options,
    });
}

function resolveMessageIngestContext(ingestContext, imapUid) {
    const context = createIngestContext(ingestContext);
    if (context.windowKind !== 'live_uid_tail') return context;

    const uid = parsePositiveInteger(imapUid);
    if (uid && uid > context.liveUidFloorExclusive) return context;
    return createHistoricalIngestContext(context.source, 'overlap');
}

function capturePreRunSyncState(folderState, uidMetadata) {
    const existingFingerprint = String(folderState?.mailboxFingerprint || '');
    const nextFingerprint = String(uidMetadata?.mailboxFingerprint || '');
    const existingUidKnown = Boolean(folderState?.uidValidityKnown);
    const nextUidKnown = Boolean(uidMetadata?.uidValidityKnown);
    const sameUidGeneration = existingUidKnown
        && nextUidKnown
        && Number(folderState?.uidValidity) === Number(uidMetadata?.uidValidity);
    const generationStable = Boolean(existingFingerprint)
        && existingFingerprint === nextFingerprint
        && sameUidGeneration;

    const latestSeqSynced = Number.parseInt(String(folderState?.latestSeqSynced ?? 0), 10) || 0;
    const uidScanHighWater = parsePositiveInteger(folderState?.uidScanHighWater);

    return Object.freeze({
        generationStable,
        latestSeqSynced,
        uidScanHighWater,
        hasStableSeqBaseline: generationStable && latestSeqSynced > 0,
        hasStableUidBaseline: generationStable && uidScanHighWater !== null,
    });
}

function isInboxFolder(folder) {
    return INBOX_FOLDER_SET.has(String(folder || '').trim().toLowerCase());
}

function toEmailImapUid(value) {
    const uid = parsePositiveInteger(value);
    return uid && uid <= EMAIL_IMAP_UID_MAX ? uid : null;
}

function buildMailboxFingerprint(account) {
    const payload = {
        email: String(account?.email || '').trim().toLowerCase(),
        username: String(account?.username || '').trim().toLowerCase(),
        imapHost: String(account?.imapHost || '').trim().toLowerCase(),
        imapPort: Number.parseInt(String(account?.imapPort || 0), 10) || null,
    };
    const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    return `sha256:${hash}`;
}

function normalizeFolderUidMetadata(boxInfo, account) {
    const uidValidity = parsePositiveInteger(boxInfo?.uidvalidity ?? boxInfo?.uidValidity);
    const uidNext = parsePositiveInteger(boxInfo?.uidnext ?? boxInfo?.uidNext);
    return {
        mailboxFingerprint: buildMailboxFingerprint(account),
        uidValidity,
        uidValidityKnown: uidValidity !== null,
        uidNext,
    };
}

function buildUidIdentity({ account, folder, imapUid, uidContext }) {
    const uid = parsePositiveInteger(imapUid);
    if (!uid) return null;

    if (uidContext?.uidValidityKnown && uidContext.mailboxFingerprint && uidContext.uidValidity) {
        return {
            accountId: account.id,
            folder,
            mailboxFingerprint: uidContext.mailboxFingerprint,
            uidValidity: uidContext.uidValidity,
            uidValidityKnown: true,
            imapUid: uid,
        };
    }

    return {
        accountId: account.id,
        folder,
        mailboxFingerprint: null,
        uidValidity: null,
        uidValidityKnown: false,
        imapUid: uid,
    };
}

function buildClaimWhere(identity) {
    if (!identity) return null;
    if (identity.uidValidityKnown) {
        return {
            accountId: identity.accountId,
            folder: identity.folder,
            mailboxFingerprint: identity.mailboxFingerprint,
            uidValidity: identity.uidValidity,
            uidValidityKnown: true,
            imapUid: identity.imapUid,
        };
    }
    return {
        accountId: identity.accountId,
        folder: identity.folder,
        uidValidityKnown: false,
        imapUid: identity.imapUid,
    };
}

function mergeSyncOptions(existingOptions = {}, nextOptions = {}) {
    const merged = { ...existingOptions, ...nextOptions };

    const existingMax = Number.parseInt(String(existingOptions.maxNewMessages ?? ''), 10);
    const nextMax = Number.parseInt(String(nextOptions.maxNewMessages ?? ''), 10);
    const maxCandidates = [existingMax, nextMax].filter(value => Number.isFinite(value) && value > 0);
    if (maxCandidates.length > 0) {
        merged.maxNewMessages = Math.min(Math.max(...maxCandidates), MAX_QUEUED_NEW_MESSAGES);
    }

    if (existingOptions.skipOverlapScan === false || nextOptions.skipOverlapScan === false) {
        merged.skipOverlapScan = false;
    }

    if (Array.isArray(existingOptions.folders) && Array.isArray(nextOptions.folders)) {
        const folders = new Set([
            ...existingOptions.folders,
            ...nextOptions.folders,
        ]);
        merged.folders = Array.from(folders);
    } else if (!Array.isArray(existingOptions.folders) || !Array.isArray(nextOptions.folders)) {
        delete merged.folders;
    }

    return merged;
}

module.exports = {
    normalizeIngestSource,
    createIngestContext,
    createHistoricalIngestContext,
    createLiveIngestContext,
    resolveMessageIngestContext,
    capturePreRunSyncState,
    isInboxFolder,
    toEmailImapUid,
    buildMailboxFingerprint,
    normalizeFolderUidMetadata,
    buildUidIdentity,
    buildClaimWhere,
    mergeSyncOptions,
};
