'use strict';

const {
    IMAP_ACCOUNT_FETCH_CONCURRENCY,
    SYNC_STATE_PATH,
    parsePositiveInteger,
    INCREMENTAL_OVERLAP_MESSAGES,
    NEW_MESSAGES_PER_RUN,
    SEED_MESSAGES_PER_FOLDER,
    BACKFILL_MESSAGES_PER_RUN,
} = require('./shared.js');
const fs = require('fs');
const path = require('path');
const {
    buildClaimWhere,
} = require('./folderState.js');
const {
    EmailImapUidClaim,
} = require('../../models');

function _normalizeFolderName(folderName) {
        return String(folderName || '').trim() || 'INBOX';
    }

function _folderLockKey(accountId, folderName) {
        return `${accountId}:${this._normalizeFolderName(folderName)}`;
    }

function _tryAcquireFolderLock(accountId, folderName) {
        const key = this._folderLockKey(accountId, folderName);
        if (this._folderLocks.has(key)) return null;
        this._folderLocks.add(key);
        return {
            key,
            release: () => {
                this._folderLocks.delete(key);
            },
        };
    }

function _isFolderLocked(accountId, folderName) {
        return this._folderLocks.has(this._folderLockKey(accountId, folderName));
    }

function _getAccountFetchCount(accountId) {
        return this._accountFetchCounts.get(String(accountId)) || 0;
    }

function _tryAcquireAccountFetchSlot(accountId) {
        const key = String(accountId);
        const max = this.clamp(IMAP_ACCOUNT_FETCH_CONCURRENCY, 1, 10);
        const current = this._getAccountFetchCount(accountId);
        if (current >= max) return null;
        this._accountFetchCounts.set(key, current + 1);
        return {
            release: () => {
                const next = Math.max(0, this._getAccountFetchCount(accountId) - 1);
                if (next <= 0) {
                    this._accountFetchCounts.delete(key);
                } else {
                    this._accountFetchCounts.set(key, next);
                }
            },
        };
    }

async function loadSyncState() {
    try {
        const state = JSON.parse(await fs.promises.readFile(SYNC_STATE_PATH,'utf8'));
        if (!state?.accounts || Array.isArray(state.accounts) || typeof state.accounts !== 'object') throw new Error('INVALID_SYNC_STATE');
        return state;
    } catch (error) {
        if (error.code === 'ENOENT') return {accounts:{}};
        throw error;
    }
}

async function saveSyncState(state) {
    const dir = path.dirname(SYNC_STATE_PATH);
    await fs.promises.mkdir(dir,{recursive:true});
    const temporary = SYNC_STATE_PATH+'.'+require('crypto').randomUUID()+'.tmp';
    const handle = await fs.promises.open(temporary,'wx',0o600);
    try {
        try {
            await handle.writeFile(JSON.stringify(state,null,2)+'\n');
            await handle.sync();
        } finally { await handle.close(); }
        if (process.env.PROCESS_ROLE==='web') throw Error('WEB_CANNOT_WRITE_SYNC_STATE');
        await this.checkOwner?.();
        await fs.promises.rename(temporary,SYNC_STATE_PATH);
        const directory = await fs.promises.open(dir,'r');
        try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) {
        await fs.promises.unlink(temporary).catch(()=>{});
        throw error;
    }
}

function mergeState(service, target, patch) {
    const snapshot = JSON.parse(JSON.stringify(patch || {}));
    const write = (service._stateWrites || Promise.resolve()).catch(()=>{}).then(async () => {
        const state = await service.loadSyncState();
        const entry = target(state);
        Object.assign(entry,snapshot);
        await service.saveSyncState(state);
        return entry;
    });
    service._stateWrites = write;
    return write;
}
function saveFolderSyncState(accountId,folderName,folderState) {
    return mergeState(this,state=>this.getFolderSyncState(state,accountId,folderName),folderState);
}
function saveAccountSyncMetadata(accountId,metadata) {
    return mergeState(this,state=>this.getAccountSyncState(state,accountId),metadata);
}

function getFolderSyncState(state, accountId, folderName) {
        if (!state.accounts[String(accountId)]) state.accounts[String(accountId)] = { folders: {} };
        if (!state.accounts[String(accountId)].folders) state.accounts[String(accountId)].folders = {};
        if (!state.accounts[String(accountId)].folders[folderName]) {
            state.accounts[String(accountId)].folders[folderName] = {
                latestSeqSynced: 0,
                backfillNextSeq: null,
                fullyBackfilled: false,
                lastRunAt: null,
                lastError: null,
            };
        }
        return state.accounts[String(accountId)].folders[folderName];
    }

function getAccountSyncState(state, accountId) {
        if (!state.accounts[String(accountId)]) state.accounts[String(accountId)] = { folders: {} };
        if (!state.accounts[String(accountId)].folders) state.accounts[String(accountId)].folders = {};
        return state.accounts[String(accountId)];
    }

function clamp(value, min, max) {
        return Math.min(Math.max(value, min), max);
    }

function prepareFolderUidState(folderState, uidMetadata, totalMessages) {
        const metadata = uidMetadata || {};
        const mailboxChanged = metadata.mailboxFingerprint && folderState.mailboxFingerprint !== metadata.mailboxFingerprint;
        const uidValidityChanged = metadata.uidValidityKnown && folderState.uidValidity !== metadata.uidValidity;
        const missingUidState = metadata.uidValidityKnown && !folderState.uidValidityKnown;
        const generationChanged = Boolean(mailboxChanged || uidValidityChanged || missingUidState);

        if (generationChanged) {
            folderState.uidScanHighWater = null;
            folderState.uidDiscoveryNextSeq = totalMessages;
            folderState.uidDiscoveryComplete = totalMessages <= 0;
        }

        if (metadata.mailboxFingerprint) folderState.mailboxFingerprint = metadata.mailboxFingerprint;
        folderState.uidValidity = metadata.uidValidityKnown ? metadata.uidValidity : null;
        folderState.uidValidityKnown = Boolean(metadata.uidValidityKnown);
        folderState.uidNext = metadata.uidNext || null;
        folderState.lastTotalMessages = totalMessages;

        if (!Number.isFinite(Number(folderState.uidDiscoveryNextSeq))) {
            folderState.uidDiscoveryNextSeq = totalMessages;
        }
        folderState.uidDiscoveryNextSeq = this.clamp(
            Number.parseInt(String(folderState.uidDiscoveryNextSeq || 0), 10) || 0,
            0,
            totalMessages
        );
        if (folderState.uidDiscoveryNextSeq <= 0) folderState.uidDiscoveryComplete = true;
        if (typeof folderState.uidDiscoveryComplete !== 'boolean') {
            folderState.uidDiscoveryComplete = totalMessages <= 0;
        }

        return {
            mailboxFingerprint: metadata.mailboxFingerprint,
            uidValidity: metadata.uidValidity,
            uidValidityKnown: Boolean(metadata.uidValidityKnown),
            uidNext: metadata.uidNext,
            generationChanged,
        };
    }

function decideUidTailWindow(folderState, uidContext) {
        const uidNext = parsePositiveInteger(uidContext?.uidNext);
        if (!uidNext || uidNext <= 1) return null;

        const end = uidNext - 1;
        const overlap = this.clamp(INCREMENTAL_OVERLAP_MESSAGES, 0, 5000);
        const highWater = parsePositiveInteger(folderState.uidScanHighWater);
        if (highWater) {
            const windowStart = Math.max(1, highWater - overlap + 1);
            const windowEnd = Math.min(end, highWater + this.clamp(NEW_MESSAGES_PER_RUN, 1, 5000));
            return windowStart <= windowEnd ? { windowStart, windowEnd } : null;
        }

        const limit = this.clamp(SEED_MESSAGES_PER_FOLDER, 1, 10000);
        return {
            windowStart: Math.max(1, end - limit + 1),
            windowEnd: end,
        };
    }

function decideUidDiscoveryWindow(folderState, totalMessages) {
        if (folderState.uidDiscoveryComplete || totalMessages <= 0) return null;
        const nextSeq = this.clamp(
            Number.parseInt(String(folderState.uidDiscoveryNextSeq || totalMessages), 10) || totalMessages,
            1,
            totalMessages
        );
        const pageSize = this.clamp(BACKFILL_MESSAGES_PER_RUN, 1, 5000);
        return {
            seqStart: Math.max(1, nextSeq - pageSize + 1),
            seqEnd: nextSeq,
        };
    }

function advanceUidScanHighWater(folderState, windowEnd, outcomes = []) {
        const hasUnknownUidFailure = outcomes.some(
            outcome => outcome?.status === 'failed' && !parsePositiveInteger(outcome.uid),
        );
        const current = parsePositiveInteger(folderState.uidScanHighWater) || 0;
        if (hasUnknownUidFailure) {
            folderState.uidScanHighWater = current || null;
            return;
        }

        const failedUids = outcomes
            .filter(outcome => outcome?.status === 'failed')
            .map(outcome => parsePositiveInteger(outcome.uid))
            .filter(Boolean)
            .sort((a, b) => a - b);

        const safeHighWater = failedUids.length > 0 ? failedUids[0] - 1 : windowEnd;
        folderState.uidScanHighWater = Math.max(current, safeHighWater);
    }

function applyUidSearchResult(folderState, result) {
        if (!result?.searchCompleted || !parsePositiveInteger(result.windowEnd)) return false;
        this.advanceUidScanHighWater(folderState, result.windowEnd, result.outcomes || []);
        return true;
    }

async function findUidClaim(identity, options = {}) {
        const where = buildClaimWhere(identity);
        if (!where) return null;
        return EmailImapUidClaim.findOne({ where, transaction: options.transaction || null });
    }

module.exports = {
    _normalizeFolderName,
    _folderLockKey,
    _tryAcquireFolderLock,
    _isFolderLocked,
    _getAccountFetchCount,
    _tryAcquireAccountFetchSlot,
    loadSyncState,
    saveSyncState,
    saveFolderSyncState,
    saveAccountSyncMetadata,
    getFolderSyncState,
    getAccountSyncState,
    clamp,
    prepareFolderUidState,
    decideUidTailWindow,
    decideUidDiscoveryWindow,
    advanceUidScanHighWater,
    applyUidSearchResult,
    findUidClaim,
};
