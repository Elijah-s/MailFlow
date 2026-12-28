'use strict';

const {
    tryAcquireAdvisoryLock,
} = require('../dbLocks');
const {
    sequelize,
    MailAccount,
} = require('../../models');
const {
    IMAP_SYNC_LOCK_STALE_MS,
    ALLOW_SELF_SIGNED_CERTS,
    IMAP_OPERATION_TIMEOUT_MS,
    SEQ_WINDOW_SIZE,
    SEED_MESSAGES_PER_FOLDER,
    NEW_MESSAGES_PER_RUN,
    BACKFILL_MESSAGES_PER_RUN,
    INCREMENTAL_OVERLAP_MESSAGES,
} = require('./shared.js');
const {
    getMailAccountSourceMutationLockName,
    findOperationalAccountByPk,
} = require('../mailAccountLifecycleService');
const {
    normalizeIngestSource,
    createIngestContext,
    normalizeFolderUidMetadata,
    capturePreRunSyncState,
    createHistoricalIngestContext,
    createLiveIngestContext,
    buildUidIdentity,
} = require('./folderState.js');
const {
    closeSafeImapConnection,
    withTimeout,
    createSafeImapConnection,
    isFatalImapError,
} = require('./connection.js');
const { isSpamFolder } = require('../../utils/manualSpamDecision');

async function syncAllAccounts(options = {}) {
        const syncOptions = {
            ...options,
            source: options.source === undefined ? 'cron' : options.source,
        };
        const distributedLock = options._skipDistributedLock
            ? { acquired: true, release: async () => {} }
            : await tryAcquireAdvisoryLock(sequelize, 'imap-sync:all-accounts');

        if (!distributedLock.acquired) {
            console.log('[IMAP Sync] Distributed sync lock not acquired, skipping...');
            return { skipped: true, reason: 'lock_not_acquired' };
        }

        if (this.syncInProgress) {
            const now = Date.now();
            const startedAt = Number.isFinite(this.syncStartedAt) ? this.syncStartedAt : null;
            const ageMs = startedAt ? now - startedAt : null;

            if (!this._batchActive && ageMs && ageMs > IMAP_SYNC_LOCK_STALE_MS) {
                console.warn(`[IMAP Sync] ⚠️ Stale sync lock detected (${Math.round(ageMs / 1000)}s), forcing unlock...`);
                this.syncInProgress = false;
                this.syncStartedAt = null;
            } else {
                console.log('[IMAP Sync] Sync already in progress, skipping...');
                await distributedLock.release();
                return { skipped: true, reason: 'sync_in_progress' };
            }
        }

        try {
            this._batchActive = true;
            this.syncInProgress = true;
            this.syncStartedAt = Date.now();
            console.log('[IMAP Sync] Starting sync for all accounts...');

            const accounts = await MailAccount.findAll({
                where: { isActive: true, removedAt: null },
            });

            if (accounts.length === 0) {
                console.log('[IMAP Sync] No active accounts found');
                return;
            }

            // One runtime lease and one source slot for interactive/IDLE operations.
            const pool = this.sourceMutationSequelize?.options?.pool?.max ?? 10;
            const requested = process.env.IMAP_FALLBACK_ACCOUNT_CONCURRENCY === '1' ? 1 : 2;
            const concurrency = Math.min(requested, Math.max(1,pool - 2));
            const remaining = [...new Map(accounts.map(account => [String(account.id),account])).values()];
            const run = async () => {
                while (remaining.length && !this.stopping) {
                    const position = remaining.findIndex(item => !this._shouldYieldMaintenanceForRealtime(item.id));
                    if (position < 0) break; // pending real-time work owns the remaining inboxes
                    const [account] = remaining.splice(position,1);
                    this._recordMaintenanceAttempt(account.id);
                    try {
                        await this.syncAccount(account, { ...syncOptions, _skipLock:true, _batchAccount:true });
                    } catch (error) {
                        console.error('[IMAP Sync] Account synchronization failed', account.id, error.code || error.name);
                    }
                }
            };
            const outcomes = await Promise.allSettled(Array.from({length:concurrency},run));
            const failure = outcomes.find(outcome=>outcome.status==='rejected');
            if (failure) throw failure.reason;

            console.log('[IMAP Sync] ✅ Sync completed for all accounts');
        } catch (error) {
            console.error('[IMAP Sync] Error:', error.message || error);
        } finally {
            this._batchActive = false;
            this.syncInProgress = false;
            this.syncStartedAt = null;
            await distributedLock.release();

            // Backfill missing bodies asynchronously so UI doesn't hang on GET /emails/:id.
            setImmediate(() => {
                this.enqueueMissingBodies().catch(err => {
                    console.error('[Body Backfill] Enqueue error:', err?.message || err);
                });
            });

            // Each account sync schedules its own targeted spam-filter pass in its finally block.
            // Do not start a second all-account pass here; it re-scans the same backlog.
        }
    }

async function syncAccount(account, options = {}) {
        const accountId = account?.id;
        const started = Date.now();
        const generationChangedFolders = new Set();
        const sourceMutationLock = await this.acquireSourceAdvisoryLock(
            this.sourceMutationSequelize,
            getMailAccountSourceMutationLockName(accountId),
        );
        const lockMs = Date.now() - started;
        try {
            const operationalAccount = await findOperationalAccountByPk(accountId);
            if (!operationalAccount) {
                return { skipped: true, reason: 'account_removed' };
            }
            return await this._syncAccountWithSourceLock(operationalAccount, {
                ...options,
                _onGenerationChangedFolder: (folderName) => {
                    generationChangedFolders.add(folderName);
                },
            });
        } finally {
            await sourceMutationLock.release();
            for (const folderName of generationChangedFolders) {
                this._clearBodyBackfillSkipsForFolder?.(accountId, folderName);
            }
            if (process.env.MAIL_RUNTIME_METRICS !== 'false') console.info(JSON.stringify({ event:'imap_latency',
                accountId:Number(accountId), lockMs, durationMs:Date.now()-started }));
        }
    }

async function _syncAccountWithSourceLock(account, options = {}) {
        const shouldUseDistributedLock = !options._skipDistributedLock && (!options._skipLock || options._batchAccount);
        const distributedLock = shouldUseDistributedLock
            ? await tryAcquireAdvisoryLock(sequelize, `imap-sync:account:${account.id}`)
            : { acquired: true, release: async () => {} };

        if (!distributedLock.acquired) {
            console.log(`[IMAP Sync] Distributed lock not acquired for account id=${account.id}, skipping...`);
            return { skipped: true, reason: 'lock_not_acquired' };
        }

        const accountSlot = options._skipFetchSlot ? { release: () => {} } : this._tryAcquireAccountFetchSlot(account.id);
        if (!accountSlot) {
            await distributedLock.release();
            console.log(`[IMAP Sync] Fetch slot busy for account id=${account.id}, skipping...`);
            return { skipped: true, reason: 'account_fetch_slot_busy' };
        }

        if (!options._skipLock) {
            if (this.syncInProgress) {
                const now = Date.now();
                const startedAt = Number.isFinite(this.syncStartedAt) ? this.syncStartedAt : null;
                const ageMs = startedAt ? now - startedAt : null;

                if (!this._batchActive && ageMs && ageMs > IMAP_SYNC_LOCK_STALE_MS) {
                    console.warn(`[IMAP Sync] ⚠️ Stale sync lock detected (${Math.round(ageMs / 1000)}s), forcing unlock...`);
                    this.syncInProgress = false;
                    this.syncStartedAt = null;
                } else {
                    console.log('[IMAP Sync] Sync already in progress, skipping...');
                    await distributedLock.release();
                    accountSlot.release();
                    return { skipped: true, reason: 'sync_in_progress' };
                }
            }
            this.syncInProgress = true;
            this.syncStartedAt = Date.now();
        }

        let connection = null;
        let syncedSpamFolder = false;
        const fullSync = Boolean(options.fullSync);
        const source = normalizeIngestSource(options.source);

        try {
            console.log(`[IMAP Sync] Syncing account id=${account.id}`);

            const config = {
                imap: {
                    user: account.username,
                    password: account.password,
                    host: account.imapHost,
                    port: account.imapPort,
                    tls: true,
                    tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                    authTimeout: 30000,
                },
            };

            const resetConnection = () => {
                closeSafeImapConnection(connection);
                connection = null;
            };

            const connectImap = async () => {
                console.log(`[IMAP Sync] Connecting to ${account.imapHost}...`);
                const conn = await withTimeout(
                    createSafeImapConnection(config, account.email),
                    IMAP_OPERATION_TIMEOUT_MS,
                    `${account.email} connect ${account.imapHost}:${account.imapPort}`
                );
                console.log(`[IMAP Sync] ✅ Connected`);
                return conn;
            };

            const ensureConnection = async () => {
                if (!connection) {
                    try {
                        connection = await connectImap();
                    } catch (err) {
                        console.error(`[IMAP Sync] Connect failed for account id=${account.id}:`, err.message);
                        resetConnection();
                        throw err;
                    }
                }
                return connection;
            };

            const openBoxSafe = async (folderName) => {
                await ensureConnection();
                try {
                    return await withTimeout(
                        connection.openBox(folderName),
                        IMAP_OPERATION_TIMEOUT_MS,
                        `${account.email} openBox ${folderName}`,
                        () => resetConnection()
                    );
                } catch (err) {
                    resetConnection();
                    throw err;
                }
            };

            const fetchSeqRangeResilient = async (
                folderName,
                seqStart,
                seqEnd,
                uidContext = null,
                ingestContext = createIngestContext(),
                depth = 0,
            ) => {
                const start = Number.parseInt(String(seqStart || 0), 10);
                const end = Number.parseInt(String(seqEnd || 0), 10);
                if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= 0 || start > end) {
                    return { processedCount: 0, savedCount: 0, outcomes: [] };
                }

                if (depth > 20) {
                    console.warn(`[IMAP Sync] ⚠️ Max split depth reached, skipping SEQ ${start}-${end} in ${folderName}`);
                    return { processedCount: 0, savedCount: 0, outcomes: [] };
                }

                try {
                    await openBoxSafe(folderName);
                    return await this.fetchAndProcessSequenceRange({
                        connection,
                        account,
                        folderName,
                        seqStart: start,
                        seqEnd: end,
                        uidContext,
                        ingestContext,
                    });
                } catch (err) {
                    const isTimeout = err?.code === 'IMAP_OP_TIMEOUT' || String(err?.message || '').includes('Timeout after');
                    if (!isTimeout) throw err;

                    console.warn(`[IMAP Sync] ⚠️ Timeout in ${folderName} SEQ ${start}-${end}; splitting...`);
                    resetConnection();

                    if (start === end) {
                        try {
                            await openBoxSafe(folderName);
                            const outcome = await this.fetchHeaderOnlySequence({
                                connection,
                                account,
                                folderName,
                                seq: start,
                                uidContext,
                                ingestContext,
                            });
                            if (outcome.status === 'saved' || outcome.status === 'existing') {
                                console.log(`[IMAP Sync] ✅ Recovered via header-only fetch: SEQ ${start} in ${folderName}`);
                                return {
                                    processedCount: 1,
                                    savedCount: outcome.status === 'saved' ? 1 : 0,
                                    outcomes: [outcome],
                                };
                            }
                            return { processedCount: 1, savedCount: 0, outcomes: [outcome] };
                        } catch (headerErr) {
                            console.warn(`[IMAP Sync] Header-only recovery failed for SEQ ${start} in ${folderName}:`, headerErr.message);
                            return {
                                processedCount: 1,
                                savedCount: 0,
                                outcomes: [{ status: 'failed', uid: null, error: headerErr.message }],
                            };
                        } finally {
                            resetConnection();
                        }
                    }

                    const mid = Math.floor((start + end) / 2);
                    const left = await fetchSeqRangeResilient(
                        folderName,
                        start,
                        mid,
                        uidContext,
                        ingestContext,
                        depth + 1,
                    );
                    const right = await fetchSeqRangeResilient(
                        folderName,
                        mid + 1,
                        end,
                        uidContext,
                        ingestContext,
                        depth + 1,
                    );
                    return {
                        processedCount: left.processedCount + right.processedCount,
                        savedCount: left.savedCount + right.savedCount,
                        outcomes: [...(left.outcomes || []), ...(right.outcomes || [])],
                    };
                }
            };

            await ensureConnection();

            // Get all available folders from the server (flatten nested boxes)
            const boxes = await withTimeout(
                connection.getBoxes(),
                IMAP_OPERATION_TIMEOUT_MS,
                `${account.email} getBoxes`
            );
            const flattenBoxes = (node, prefix = '') => {
                const result = [];
                for (const [name, box] of Object.entries(node)) {
                    const delimiter = box.delimiter || '/';
                    const fullName = prefix ? `${prefix}${delimiter}${name}` : name;
                    result.push(fullName);
                    if (box.children) {
                        result.push(...flattenBoxes(box.children, fullName));
                    }
                }
                return result;
            };
            const allFolderNames = flattenBoxes(boxes);
            console.log('[IMAP Sync] Available folders:', allFolderNames);

            // Save folder list to account
            await account.update({ folders: allFolderNames });
            console.log('[IMAP Sync] Saved folder list to database');

            let totalSynced = 0;
            const availableFoldersUpdatedAt = new Date().toISOString();
            await this.saveAccountSyncMetadata(account.id, {
                availableFolders: allFolderNames,
                availableFoldersUpdatedAt,
            });
            const folderSummaries = [];

            // Sync each folder
            let foldersToSync = allFolderNames;
            if (Array.isArray(options.folders) && options.folders.length > 0) {
                const folderSet = new Set(options.folders);
                foldersToSync = allFolderNames.filter(name => folderSet.has(name));
            }

            for (const folderName of foldersToSync) {
                if (this.stopping) break;
                const folderLock = this._tryAcquireFolderLock(account.id, folderName);
                if (!folderLock) {
                    console.log(`[IMAP Sync] Folder ${folderName} is already syncing for account id=${account.id}, skipping this pass`);
                    folderSummaries.push({ folder: folderName, totalMessages: null, processed: 0, saved: 0, skipped: true, reason: 'folder_lock_busy' });
                    continue;
                }
                const latestState = await this.loadSyncState();
                const folderState = this.getFolderSyncState(latestState, account.id, folderName);
                if (isSpamFolder(folderName)) {
                    syncedSpamFolder = true;
                }
                try {
                    console.log(`[IMAP Sync] Syncing folder: ${folderName}`);
                    folderState.lastError = null;

                    // Fetch folder STATUS to get reliable message count BEFORE opening
                    // STATUS is a separate IMAP command that always queries the server for fresh data
                    // This is critical because openBox may return cached values from the connection
                    let statusTotal = 0;
                    try {
                        statusTotal = await withTimeout(
                            new Promise((resolve, reject) => {
                                connection.imap.status(folderName, (err, status) => {
                                    if (err) return reject(err);
                                    resolve(status.messages?.total || 0);
                                });
                            }),
                            IMAP_OPERATION_TIMEOUT_MS,
                            `${account.email} status ${folderName}`
                        );
                    } catch (err) {
                    console.log(`[IMAP Sync] Status check failed for ${folderName}:`, err.message);
                    }

                    const boxInfo = await openBoxSafe(folderName) || {};
                    const boxTotal = boxInfo.messages?.total || 0;
                    // CRITICAL: Prefer STATUS result over openBox result
                    // STATUS is always fresh; openBox may return stale cached data
                    const totalMessages = statusTotal > 0 ? Math.max(statusTotal, boxTotal) : boxTotal;

                    // Log when there's a discrepancy to help diagnose sync issues
                    if (statusTotal > 0 && boxTotal > 0 && statusTotal !== boxTotal) {
                        console.log(`[IMAP Sync] ⚠️ Message count discrepancy in ${folderName}: STATUS=${statusTotal}, BOX=${boxTotal}, using=${totalMessages}`);
                    }

                    const uidMetadata = normalizeFolderUidMetadata(boxInfo, account);
                    const preRunState = capturePreRunSyncState(folderState, uidMetadata);
                    const uidContext = this.prepareFolderUidState(folderState, uidMetadata, totalMessages);
                    if (uidContext?.generationChanged) {
                        if (typeof options._onGenerationChangedFolder === 'function') {
                            options._onGenerationChangedFolder(folderName);
                        } else {
                            setImmediate(() => {
                                this._clearBodyBackfillSkipsForFolder?.(account.id, folderName);
                            });
                        }
                    }

                    if (totalMessages === 0) {
                        console.log(`[IMAP Sync] No emails in ${folderName}, skipping`);
                        folderState.lastRunAt = new Date().toISOString();
                        folderState.latestSeqSynced = 0;
                        folderState.backfillNextSeq = 0;
                        folderState.fullyBackfilled = true;
                        await this.saveFolderSyncState(account.id, folderName, folderState);
                        folderSummaries.push({ folder: folderName, totalMessages: 0, processed: 0, saved: 0, skipped: true });
                        continue;
                    }

                    let processedCount = 0;
                    let savedCount = 0;

                    if (fullSync) {
                        const latestSeq = totalMessages;
                        const earliestSeq = 1;
                        const effectiveTotal = totalMessages;
                        const fullSyncOutcomes = [];

                        for (let windowEnd = latestSeq; windowEnd >= earliestSeq; windowEnd -= SEQ_WINDOW_SIZE) {
                            const windowStart = Math.max(earliestSeq, windowEnd - SEQ_WINDOW_SIZE + 1);
                            console.log(`[IMAP Sync] Fetching SEQ ${windowStart}-${windowEnd} in ${folderName}`);

                            const { processedCount: processed, savedCount: saved, outcomes } = await fetchSeqRangeResilient(
                                folderName,
                                windowStart,
                                windowEnd,
                                uidContext,
                                createHistoricalIngestContext(source, 'full'),
                            );

                            processedCount += processed;
                            savedCount += saved;
                            fullSyncOutcomes.push(...(outcomes || []));

                            const progress = Math.round((processedCount / effectiveTotal) * 100);
                            console.log(`[IMAP Sync] Progress: ${processedCount}/${effectiveTotal} (${progress}%) - Saved: ${savedCount} new emails`);
                        }

                        console.log(`[IMAP Sync] ✅ Completed ${folderName}: Processed ${processedCount}, Saved ${savedCount} new emails (from ${effectiveTotal} total in folder)`);
                        totalSynced += savedCount;
                        folderState.lastRunAt = new Date().toISOString();
                        folderState.latestSeqSynced = latestSeq;
                        folderState.backfillNextSeq = 0;
                        folderState.fullyBackfilled = true;
                        const hasFailedUid = fullSyncOutcomes.some(outcome => outcome?.status === 'failed');
                        if (!hasFailedUid) {
                            folderState.uidDiscoveryNextSeq = 0;
                            folderState.uidDiscoveryComplete = true;
                        }
                        await this.saveFolderSyncState(account.id, folderName, folderState);
                        folderSummaries.push({ folder: folderName, totalMessages, processed: processedCount, saved: savedCount, fullSync: true });
                        continue;
                    }

                    folderState.lastRunAt = new Date().toISOString();

                    const latestSeq = totalMessages;
                    const effectiveSeed = this.clamp(SEED_MESSAGES_PER_FOLDER, 1, 10000);
                    const requestedNewPerRun = Number.parseInt(String(options.maxNewMessages || ''), 10);
                    const effectiveNewPerRun = this.clamp(
                        Number.isFinite(requestedNewPerRun) && requestedNewPerRun > 0 ? requestedNewPerRun : NEW_MESSAGES_PER_RUN,
                        1,
                        5000
                    );
                    const effectiveBackfillPerRun = this.clamp(BACKFILL_MESSAGES_PER_RUN, 1, 5000);

                    if (!Number.isFinite(folderState.latestSeqSynced)) folderState.latestSeqSynced = 0;
                    if (!Number.isFinite(folderState.backfillNextSeq)) folderState.backfillNextSeq = null;

                    const tailWindow = this.decideUidTailWindow(folderState, uidContext);
                    if (tailWindow) {
                        const hasLiveUidTail = preRunState.hasStableUidBaseline
                            && tailWindow.windowEnd > preRunState.uidScanHighWater;
                        const tailIngestContext = hasLiveUidTail
                            ? createLiveIngestContext(source, 'live_uid_tail', {
                                liveUidFloorExclusive: preRunState.uidScanHighWater,
                            })
                            : createHistoricalIngestContext(
                                source,
                                preRunState.hasStableUidBaseline ? 'overlap' : 'baseline',
                            );
                        console.log(`[IMAP Sync] UID tail recovery: UID ${tailWindow.windowStart}-${tailWindow.windowEnd} in ${folderName}`);
                        await openBoxSafe(folderName);
                        const uidResult = await this.fetchAndProcessUidRange({
                            connection,
                            account,
                            folderName,
                            windowStart: tailWindow.windowStart,
                            windowEnd: tailWindow.windowEnd,
                            uidContext,
                            ingestContext: tailIngestContext,
                        });
                        processedCount += uidResult.processedCount;
                        savedCount += uidResult.savedCount;
                        this.applyUidSearchResult(folderState, uidResult);
                    }

                    const discoveryWindow = this.decideUidDiscoveryWindow(folderState, totalMessages);
                    if (discoveryWindow) {
                        console.log(`[IMAP Sync] UID discovery: SEQ ${discoveryWindow.seqStart}-${discoveryWindow.seqEnd} in ${folderName}`);
                        await openBoxSafe(folderName);
                        const discovered = await this.fetchSequenceUidPage({
                            connection,
                            account,
                            folderName,
                            seqStart: discoveryWindow.seqStart,
                            seqEnd: discoveryWindow.seqEnd,
                        });

                        let discoveryFailed = false;
                        for (const { uid } of discovered) {
                            const identity = buildUidIdentity({ account, folder: folderName, imapUid: uid, uidContext });
                            const existingClaim = await this.findUidClaim(identity);
                            if (existingClaim) continue;

                            await openBoxSafe(folderName);
                            const { processedCount: processed, savedCount: saved, outcomes } = await this.fetchAndProcessUidRange({
                                connection,
                                account,
                                folderName,
                                windowStart: uid,
                                windowEnd: uid,
                                uidContext,
                                ingestContext: createHistoricalIngestContext(source, 'uid_discovery'),
                            });
                            processedCount += processed;
                            savedCount += saved;
                            if ((outcomes || []).some(outcome => outcome.status === 'failed')) {
                                discoveryFailed = true;
                            }
                        }

                        if (!discoveryFailed) {
                            folderState.uidDiscoveryNextSeq = discoveryWindow.seqStart - 1;
                            folderState.uidDiscoveryComplete = folderState.uidDiscoveryNextSeq <= 0;
                        }
                    }

                    if (folderState.latestSeqSynced > latestSeq) {
                        folderState.latestSeqSynced = latestSeq;
                    }

                    if (!folderState.latestSeqSynced || folderState.latestSeqSynced <= 0) {
                        const seedStart = Math.max(1, latestSeq - effectiveSeed + 1);
                        console.log(`[IMAP Sync] Seed sync (recent ${latestSeq - seedStart + 1} msgs): SEQ ${seedStart}-${latestSeq} in ${folderName}`);

                        const { processedCount: processed, savedCount: saved } = await fetchSeqRangeResilient(
                            folderName,
                            seedStart,
                            latestSeq,
                            uidContext,
                            createHistoricalIngestContext(source, 'seed'),
                        );

                        processedCount += processed;
                        savedCount += saved;
                        folderState.latestSeqSynced = latestSeq;
                        folderState.backfillNextSeq = seedStart - 1;
                        folderState.fullyBackfilled = folderState.backfillNextSeq <= 0;

                        if (!folderState.fullyBackfilled && folderState.backfillNextSeq > 0) {
                            const backfillEnd = folderState.backfillNextSeq;
                            const backfillStart = Math.max(1, backfillEnd - effectiveBackfillPerRun + 1);
                            console.log(`[IMAP Sync] Backfill sync (older msgs): SEQ ${backfillStart}-${backfillEnd} in ${folderName}`);

                            const { processedCount: processedBackfill, savedCount: savedBackfill } = await fetchSeqRangeResilient(
                                folderName,
                                backfillStart,
                                backfillEnd,
                                uidContext,
                                createHistoricalIngestContext(source, 'backfill'),
                            );

                            processedCount += processedBackfill;
                            savedCount += savedBackfill;
                            folderState.backfillNextSeq = backfillStart - 1;
                            folderState.fullyBackfilled = folderState.backfillNextSeq <= 0;
                        }
                    } else {
                        if (folderState.latestSeqSynced < latestSeq) {
                            const nextNewSeq = folderState.latestSeqSynced + 1;
                            const newEnd = Math.min(latestSeq, nextNewSeq + effectiveNewPerRun - 1);
                            console.log(`[IMAP Sync] Incremental sync (new msgs): SEQ ${nextNewSeq}-${newEnd} in ${folderName}`);

                            const incrementalContext = preRunState.hasStableSeqBaseline
                                ? createLiveIngestContext(source, 'live_seq_tail')
                                : createHistoricalIngestContext(source, 'baseline');
                            const { processedCount: processed, savedCount: saved } = await fetchSeqRangeResilient(
                                folderName,
                                nextNewSeq,
                                newEnd,
                                uidContext,
                                incrementalContext,
                            );

                            processedCount += processed;
                            savedCount += saved;
                            folderState.latestSeqSynced = newEnd;
                        }

                        // Overlap re-scan: re-fetch the last N already-synced messages to recover from
                        // occasional missed inserts (e.g. transient parse/db errors) and SEQ drift.
                        // Can be skipped for IDLE-triggered syncs to avoid timeout on slow IMAP servers
                        const skipOverlap = options.skipOverlapScan === true;
                        const overlap = skipOverlap ? 0 : this.clamp(INCREMENTAL_OVERLAP_MESSAGES, 0, 5000);
                        if (overlap > 0 && folderState.latestSeqSynced > 1) {
                            const overlapEnd = folderState.latestSeqSynced;
                            const overlapStart = Math.max(1, overlapEnd - overlap + 1);
                            if (overlapStart < overlapEnd) {
                                console.log(`[IMAP Sync] Overlap scan: SEQ ${overlapStart}-${overlapEnd} in ${folderName}`);
                                const { processedCount: processedOverlap, savedCount: savedOverlap } = await fetchSeqRangeResilient(
                                    folderName,
                                    overlapStart,
                                    overlapEnd,
                                    uidContext,
                                    createHistoricalIngestContext(source, 'overlap'),
                                );
                                processedCount += processedOverlap;
                                savedCount += savedOverlap;
                            }
                        } else if (skipOverlap) {
                            console.log(`[IMAP Sync] Skipping overlap scan (IDLE-triggered sync)`);
                        }

                        if (folderState.backfillNextSeq === null || folderState.backfillNextSeq === undefined) {
                            folderState.backfillNextSeq = Math.max(0, folderState.latestSeqSynced - 1);
                        }

                        if (!folderState.fullyBackfilled && folderState.backfillNextSeq > 0) {
                            const backfillEnd = folderState.backfillNextSeq;
                            const backfillStart = Math.max(1, backfillEnd - effectiveBackfillPerRun + 1);
                            console.log(`[IMAP Sync] Backfill sync (older msgs): SEQ ${backfillStart}-${backfillEnd} in ${folderName}`);

                            const { processedCount: processed, savedCount: saved } = await fetchSeqRangeResilient(
                                folderName,
                                backfillStart,
                                backfillEnd,
                                uidContext,
                                createHistoricalIngestContext(source, 'backfill'),
                            );

                            processedCount += processed;
                            savedCount += saved;
                            folderState.backfillNextSeq = backfillStart - 1;
                            folderState.fullyBackfilled = folderState.backfillNextSeq <= 0;
                        }
                    }

                    await this.saveFolderSyncState(account.id, folderName, folderState);
                    console.log(`[IMAP Sync] ✅ Completed ${folderName}: Processed ${processedCount}, Saved ${savedCount} new emails (total messages: ${totalMessages})`);
                    totalSynced += savedCount;
                    folderSummaries.push({ folder: folderName, totalMessages, processed: processedCount, saved: savedCount, fullSync: false });
                } catch (err) {
                    console.log(`[IMAP Sync] Error syncing ${folderName}:`, err.message);
                    folderState.lastError = err.message;
                    folderState.lastRunAt = new Date().toISOString();
                    await this.saveFolderSyncState(account.id, folderName, folderState);
                    folderSummaries.push({ folder: folderName, totalMessages: null, processed: 0, saved: 0, error: err.message });

                    if (isFatalImapError(err)) {
                        throw err;
                    }
                } finally {
                    folderLock.release();
                }
            }

            console.log(`[IMAP Sync] Total synced for account id=${account.id}: ${totalSynced} new emails`);
            return { skipped: false, accountId: account.id, email: account.email, totalSynced, folders: folderSummaries };
        } catch (error) {
            console.error('[IMAP Sync] Error:', error.message);
            return { skipped: false, accountId: account.id, email: account.email, totalSynced: 0, error: error.message };
        } finally {
            // Use safe connection cleanup
            closeSafeImapConnection(connection);
            connection = null;

            if (!options._skipLock) {
                this.syncInProgress = false;
                this.syncStartedAt = null;
            }

            await distributedLock.release();
            accountSlot.release();

            // 🚀 Trigger AI spam filter only when a spam/junk/ad/quarantine folder was actually synced
            if (syncedSpamFolder && (options._skipLock || !this.syncInProgress)) {
                setImmediate(() => {
                    try {
                        const spamFilter = require('../spamFilter');
                        // Use processAccountSpam instead of processAllAccounts for targeted efficiency
                        spamFilter.processAccountSpam(account).catch(err => {
                            console.error(`[Spam Filter] Error processing account id=${account.id}:`, err.message || err);
                        });
                    } catch (err) {
                        console.error('[Spam Filter] Import/init error:', err.message || err);
                    }
                });
            }
        }
    }

module.exports = {
    syncAllAccounts,
    syncAccount,
    _syncAccountWithSourceLock,
};
