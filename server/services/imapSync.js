'use strict';

const { acquireAdvisorySharedLock, acquireTransactionAdvisoryLock, tryAcquireAdvisoryLock } = require('./dbLocks');
const { sequelize, sourceMutationSequelize } = require('../models');
const botNotificationEventService = require('./botNotification/eventService');
const botNotificationSavepoint = require('./botNotification/savepoint');
const imapAttachmentStaging = require('./imapAttachmentStaging');
const { processIncomingEmailAutomations } = require('./imapSync/automations');
const { closeAllImapConnections } = require('./imapSync/connection');
const { defaultBodyBackfillSkipStore } = require('./imapSync/bodyBackfillSkipStore');
const {
    parsePositiveInteger,
    toEmailImapUid,
    buildMailboxFingerprint,
    normalizeFolderUidMetadata,
    buildUidIdentity,
    buildClaimWhere,
    mergeSyncOptions,
    normalizeIngestSource,
    createIngestContext,
    createHistoricalIngestContext,
    createLiveIngestContext,
    resolveMessageIngestContext,
    capturePreRunSyncState,
    isInboxFolder,
} = require('./imapSync/folderState');

class ImapSyncService {
    constructor() {
        this.syncInProgress = false;
        this.syncStartedAt = null;

        // Sync queue for handling concurrent sync requests
        this._syncQueue = new Map(); // accountId -> { account, priority, enqueuedAt }
        this._processingQueue = false;
        this._realtimeQueue = new Map(); // accountId:folder -> realtime INBOX job
        this._processingRealtimeQueue = false;
        this._realtimeRetryTimer = null;
        this._folderLocks = new Set(); // accountId:folder
        this._accountFetchCounts = new Map(); // accountId -> active fetch connections
        this._maintenanceRealtimeYieldCounts = new Map(); // accountId -> consecutive realtime yields

        this._bodyFetchQueue = new Map(); // emailId -> job
        this._bodyFetchActive = 0;
        this._bodyFetchTimer = null;
        this._missingBodySweepInProgress = false;
        this.bodyBackfillSkipStore = defaultBodyBackfillSkipStore;
        this._attachmentCleanupTimer = null;
        this._attachmentCleanupInProgress = false;
        this.acquireSourceAdvisoryLock = acquireAdvisorySharedLock;
        this.sourceMutationSequelize = sourceMutationSequelize;
        this.botNotificationEventService = botNotificationEventService;
        this.botNotificationSavepoint = botNotificationSavepoint;
        this.processIncomingEmailAutomations = processIncomingEmailAutomations;
        this.attachmentStaging = imapAttachmentStaging;
        this.attachmentManifestDir = imapAttachmentStaging.DEFAULT_MANIFEST_DIR;
        this.acquireAttachmentTransactionLock = (manifestId, transaction) => (
            acquireTransactionAdvisoryLock(
                sequelize,
                this.attachmentStaging.getManifestLockName(manifestId),
                transaction,
            )
        );
        this.acquireAttachmentCleanupLock = manifestId => tryAcquireAdvisoryLock(
            this.sourceMutationSequelize,
            this.attachmentStaging.getManifestLockName(manifestId),
        );
    }
}

const implementations = Object.assign({},
    require('./imapSync/connectionMethods'),
    require('./imapSync/folderStateMethods'),
    require('./imapSync/backfillMethods'),
    require('./imapSync/historyMethods'),
    require('./imapSync/accountSyncMethods'),
    require('./imapSync/realtimeMethods'),
    require('./imapSync/parsingMethods'),
);

const methodOrder = [
    "startAttachmentCleanupWorker",
    "stopAttachmentCleanupWorker",
    "retryStaleAttachmentCleanup",
    "_getBodyBackfillSkipStore",
    "_getBodyBackfillSkipConfig",
    "_recordBodyBackfillSkip",
    "_clearBodyBackfillSkip",
    "_clearBodyBackfillSkipsForAccount",
    "_clearBodyBackfillSkipsForFolder",
    "_clearBodyFetchTimer",
    "_scheduleBodyFetchWorker",
    "_computeBackoffMs",
    "_isRetryableBodyFetchError",
    "queueBodyFetch",
    "removeAccount",
    "_normalizeFolderName",
    "_folderLockKey",
    "_tryAcquireFolderLock",
    "_isFolderLocked",
    "_getAccountFetchCount",
    "_tryAcquireAccountFetchSlot",
    "_isRealtimeInboxRequest",
    "_hasRealtimeWorkForAccount",
    "_shouldYieldMaintenanceForRealtime",
    "_recordMaintenanceAttempt",
    "_scheduleRealtimeWorker",
    "enqueueRealtimeSync",
    "enqueueMissingBodies",
    "_runBodyFetchJob",
    "_processBodyFetchQueue",
    "getUploadsFilenameFromPath",
    "areAllAttachmentFilesPresent",
    "getEmailSourceUid",
    "getLatestEmailUidClaimSnapshot",
    "findEmailUidByMessageIdDetailed",
    "findEmailUidByMessageId",
    "resolveSourceUidForEmailDetailed",
    "resolveSourceUidForEmail",
    "assertFetchedMessageMatches",
    "fetchAttachmentsForEmail",
    "_fetchAttachmentsWithSourceLock",
    "fetchBodyForEmail",
    "_fetchBodyWithSourceLock",
    "loadSyncState",
    "saveSyncState",
    "saveFolderSyncState",
    "saveAccountSyncMetadata",
    "getFolderSyncState",
    "getAccountSyncState",
    "clamp",
    "prepareFolderUidState",
    "decideUidTailWindow",
    "decideUidDiscoveryWindow",
    "advanceUidScanHighWater",
    "applyUidSearchResult",
    "findUidClaim",
    "fetchAndProcessUidRange",
    "fetchAndProcessSequenceRange",
    "fetchSequenceUidPage",
    "fetchSequenceRangeResilient",
    "fetchHeaderOnlySequence",
    "syncFolder",
    "_syncFolderWithSourceLock",
    "_processRealtimeQueue",
    "enqueueSync",
    "_processQueue",
    "syncAllAccounts",
    "syncAccount",
    "_syncAccountWithSourceLock",
    "extractRawMessage",
    "buildGeneratedMessageId",
    "buildDerivedMessageId",
    "parseRawEmailPayload",
    "normalizeRecipientAddresses",
    "hasCompatibleRecipients",
    "isSameParsedMessage",
    "hasSameMessageContent",
    "extractRfcMessageIdBase",
    "hasSameRfcIdentity",
    "getAttachmentContentHash",
    "getComparableAttachmentDescriptors",
    "hasSameOutgoingAttachmentContent",
    "hasSameAttachmentContent",
    "isStrictParsedMessageMatch",
    "normalizeComparableHeaderValue",
    "hasExactNormalizedRecipients",
    "isOutgoingSentCopyMatch",
    "matchesUidClaimCandidate",
    "hasAnyUidClaimForEmail",
    "findLegacyUnknownUidCandidate",
    "isAttachmentPathReferenced",
    "persistParsedAttachments",
    "finalizeParsedAttachments",
    "discardParsedAttachments",
    "isUniqueMessageIdConflict",
    "ensureUidClaimForExisting",
    "bindUidClaimToExisting",
    "claimOrReturnExisting",
    "resolveExistingMessage",
    "resetReplyChainIfNeeded",
    "recordNewEmailNotificationFacts",
    "createEmailWithTicketAndClaim",
    "processMessageWithOutcome",
    "processMessage",
    "getSyncStatus",
    "markAsReadOnServer",
    "markAsUnreadOnServer",
    "updateEmailFlags",
    "moveEmailOnServer",
    "markAllAsReadOnServer"
];
for (const name of methodOrder) {
    Object.defineProperty(ImapSyncService.prototype, name, {
        value: implementations[name],
        writable: true,
        configurable: true,
    });
}

const imapSyncService = new ImapSyncService();

// Export both the service instance and utility functions
module.exports = imapSyncService;
module.exports.closeAllImapConnections = closeAllImapConnections;
module.exports._internal = {
    processIncomingEmailAutomations,
    parsePositiveInteger,
    toEmailImapUid,
    buildMailboxFingerprint,
    normalizeFolderUidMetadata,
    buildUidIdentity,
    buildClaimWhere,
    mergeSyncOptions,
    normalizeIngestSource,
    createIngestContext,
    createHistoricalIngestContext,
    createLiveIngestContext,
    resolveMessageIngestContext,
    capturePreRunSyncState,
    isInboxFolder,
};
