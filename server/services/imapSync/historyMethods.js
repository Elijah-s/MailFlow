'use strict';

const {
    createIngestContext,
    resolveMessageIngestContext,
    normalizeFolderUidMetadata,
    capturePreRunSyncState,
    normalizeIngestSource,
    createLiveIngestContext,
    createHistoricalIngestContext,
    mergeSyncOptions,
} = require('./folderState.js');
const {
    withTimeout,
    closeSafeImapConnection,
    createSafeImapConnection,
} = require('./connection.js');
const {
    IMAP_OPERATION_TIMEOUT_MS,
    parsePositiveInteger,
    BATCH_SIZE,
    IMAP_MESSAGE_PROCESS_CONCURRENCY,
    ALLOW_SELF_SIGNED_CERTS,
    NEW_MESSAGES_PER_RUN,
    MAX_QUEUED_NEW_MESSAGES,
    INCREMENTAL_OVERLAP_MESSAGES,
    IMAP_REALTIME_RETRY_DELAY_MS,
} = require('./shared.js');
const {
    getMailAccountSourceMutationLockName,
    findOperationalAccountByPk,
} = require('../mailAccountLifecycleService');

const IMAP_RAW_BODY_FETCH_CHUNK_SIZE = Math.min(
    Math.max(parsePositiveInteger(process.env.IMAP_RAW_BODY_FETCH_CHUNK_SIZE) || 25, 1),
    200,
);

async function searchUidList({ connection, account, folderName, windowStart, windowEnd }) {
        const rawUids = await withTimeout(
            new Promise((resolve, reject) => {
                connection.imap.search([['UID', `${windowStart}:${windowEnd}`]], (err, results) => {
                    if (err) return reject(err);
                    resolve(Array.isArray(results) ? results : []);
                });
            }),
            IMAP_OPERATION_TIMEOUT_MS,
            `account ${account.id} ${folderName} search UID list ${windowStart}-${windowEnd}`,
            () => closeSafeImapConnection(connection),
        );
        return [...new Set(
            rawUids
                .map(uid => parsePositiveInteger(uid))
                .filter(uid => uid && uid >= windowStart && uid <= windowEnd),
        )].sort((left, right) => left - right);
    }

async function fetchAndProcessUidRange({
        connection,
        account,
        folderName,
        windowStart,
        windowEnd,
        uidContext = null,
        ingestContext = createIngestContext(),
    }) {
        if (!windowStart || !windowEnd || windowStart > windowEnd) {
            return {
                processedCount: 0,
                savedCount: 0,
                outcomes: [],
                searchCompleted: false,
                windowStart: null,
                windowEnd: null,
            };
        }

        const fetchOptions = {
            bodies: [''],
            markSeen: false,
        };

        let processedCount = 0;
        let savedCount = 0;
        const outcomes = [];

        if (typeof connection?.imap?.search === 'function') {
            const matchedUids = await searchUidList({
                connection,
                account,
                folderName,
                windowStart,
                windowEnd,
            });
            if (matchedUids.length === 0) {
                return {
                    processedCount: 0,
                    savedCount: 0,
                    outcomes: [],
                    searchCompleted: true,
                    windowStart,
                    windowEnd,
                };
            }

            for (let chunkStart = 0; chunkStart < matchedUids.length; chunkStart += IMAP_RAW_BODY_FETCH_CHUNK_SIZE) {
                const uidChunk = matchedUids.slice(chunkStart, chunkStart + IMAP_RAW_BODY_FETCH_CHUNK_SIZE);
                const chunkRangeLabel = `${uidChunk[0]}-${uidChunk[uidChunk.length - 1]}`;
                const chunkMessages = await withTimeout(
                    connection.search([['UID', uidChunk.join(',')]], fetchOptions),
                    IMAP_OPERATION_TIMEOUT_MS,
                    `account ${account.id} ${folderName} fetch UID chunk ${chunkRangeLabel}`,
                    () => closeSafeImapConnection(connection),
                );
                const sortedChunk = [...chunkMessages].sort((left, right) => {
                    const leftUid = parsePositiveInteger(left?.attributes?.uid) || 0;
                    const rightUid = parsePositiveInteger(right?.attributes?.uid) || 0;
                    return leftUid - rightUid;
                });

                console.log(`[IMAP Sync] Processing UID chunk: ${chunkStart + 1}-${chunkStart + uidChunk.length} of ${matchedUids.length} (UID ${chunkRangeLabel}) in ${folderName}`);

                for (const item of sortedChunk) {
                    const messageContext = resolveMessageIngestContext(ingestContext, item?.attributes?.uid);
                    const outcome = await this.processMessageWithOutcome(item, account, folderName, {
                        uidContext,
                        ingestContext: messageContext,
                    });
                    outcomes.push(outcome);
                    if (outcome.status === 'saved') savedCount++;
                    processedCount++;
                }
            }

            return {
                processedCount,
                savedCount,
                outcomes,
                searchCompleted: true,
                windowStart,
                windowEnd,
            };
        }

        const searchCriteria = [['UID', `${windowStart}:${windowEnd}`]];
        const messagesToProcess = await withTimeout(
            connection.search(searchCriteria, fetchOptions),
            IMAP_OPERATION_TIMEOUT_MS,
            `account ${account.id} ${folderName} fetch UID ${windowStart}-${windowEnd}`,
            () => closeSafeImapConnection(connection)
        );
        const windowTotal = messagesToProcess.length;
        if (windowTotal === 0) {
            return {
                processedCount: 0,
                savedCount: 0,
                outcomes: [],
                searchCompleted: true,
                windowStart,
                windowEnd,
            };
        }

        const sortedMessages = [...messagesToProcess].sort((left, right) => {
            const leftUid = parsePositiveInteger(left?.attributes?.uid) || 0;
            const rightUid = parsePositiveInteger(right?.attributes?.uid) || 0;
            return leftUid - rightUid;
        });

        for (let startIdx = 0; startIdx < sortedMessages.length; startIdx += BATCH_SIZE) {
            const batch = sortedMessages.slice(startIdx, startIdx + BATCH_SIZE);
            const endIdx = startIdx + batch.length - 1;

            console.log(`[IMAP Sync] Processing batch: ${startIdx + 1}-${endIdx + 1} of ${windowTotal} (UID ${windowStart}-${windowEnd}) in ${folderName}`);

            for (const item of batch) {
                const messageContext = resolveMessageIngestContext(ingestContext, item?.attributes?.uid);
                const outcome = await this.processMessageWithOutcome(item, account, folderName, {
                    uidContext,
                    ingestContext: messageContext,
                });
                outcomes.push(outcome);
                if (outcome.status === 'saved') savedCount++;
                processedCount++;
            }
        }

        return {
            processedCount,
            savedCount,
            outcomes,
            searchCompleted: true,
            windowStart,
            windowEnd,
        };
    }

async function fetchAndProcessSequenceRange({
        connection,
        account,
        folderName,
        seqStart,
        seqEnd,
        uidContext = null,
        ingestContext = createIngestContext(),
    }) {
        if (!seqStart || !seqEnd || seqStart > seqEnd) return { processedCount: 0, savedCount: 0, outcomes: [] };

        const fetchOptions = {
            bodies: '',
            markSeen: false,
        };

        let processedCount = 0;
        let savedCount = 0;
        const outcomes = [];
        const concurrency = this.clamp(IMAP_MESSAGE_PROCESS_CONCURRENCY, 1, 50);

        for (let chunkStart = seqStart; chunkStart <= seqEnd; chunkStart += IMAP_RAW_BODY_FETCH_CHUNK_SIZE) {
            const chunkEnd = Math.min(seqEnd, chunkStart + IMAP_RAW_BODY_FETCH_CHUNK_SIZE - 1);
            const items = [];
            const label = `${account.email} ${folderName} fetch SEQ ${chunkStart}-${chunkEnd}`;

            await withTimeout(
                new Promise((resolve, reject) => {
                    const fetch = connection.imap.seq.fetch(`${chunkStart}:${chunkEnd}`, fetchOptions);

                    fetch.on('message', (msg) => {
                        let uid = null;
                        const bodyBuffers = [];

                        msg.on('attributes', (attrs) => {
                            uid = attrs.uid;
                        });

                        msg.on('body', (stream) => {
                            const chunks = [];
                            stream.on('data', (chunk) => chunks.push(chunk));
                            stream.once('end', () => {
                                bodyBuffers.push(Buffer.concat(chunks));
                            });
                        });

                        msg.once('end', () => {
                            const raw = bodyBuffers.length > 0 ? Buffer.concat(bodyBuffers) : null;
                            items.push({
                                uid: parsePositiveInteger(uid) || null,
                                raw,
                            });
                        });
                    });

                    fetch.once('error', reject);
                    fetch.once('end', resolve);
                }),
                IMAP_OPERATION_TIMEOUT_MS,
                label,
                () => {
                    try {
                        // Break out of stuck IMAP operations so the next cron run can reconnect cleanly.
                        connection.end();
                    } catch (err) {
                        console.error('[IMAP Sync] Error closing connection on timeout:', err.message);
                    }
                }
            );

            if (items.length > 0) {
                for (let i = 0; i < items.length; i += concurrency) {
                    const batch = items.slice(i, i + concurrency);
                    const results = await Promise.all(batch.map(async ({ uid, raw }) => {
                        const item = {
                            attributes: { uid },
                            parts: [{ which: '', body: raw }],
                        };
                        return this.processMessageWithOutcome(item, account, folderName, {
                            uidContext,
                            ingestContext,
                        });
                    }));

                    for (const result of results) {
                        outcomes.push(result);
                        if (result.status === 'saved') savedCount++;
                        processedCount++;
                    }
                }
            }
        }

        return { processedCount, savedCount, outcomes };
    }

async function fetchSequenceUidPage({ connection, account, folderName, seqStart, seqEnd }) {
        if (!seqStart || !seqEnd || seqStart > seqEnd) return [];

        const items = [];
        const label = `${account.email} ${folderName} discover UIDs SEQ ${seqStart}-${seqEnd}`;

        await withTimeout(
            new Promise((resolve, reject) => {
                const fetch = connection.imap.seq.fetch(`${seqStart}:${seqEnd}`, {
                    bodies: ['HEADER'],
                    markSeen: false,
                });

                fetch.on('message', (msg, seqno) => {
                    let uid = null;
                    msg.on('attributes', (attrs) => {
                        uid = attrs?.uid || uid;
                    });
                    msg.on('body', (stream) => {
                        stream.resume();
                    });
                    msg.once('end', () => {
                        const parsedUid = parsePositiveInteger(uid);
                        if (parsedUid) items.push({ seqno, uid: parsedUid });
                    });
                });

                fetch.once('error', reject);
                fetch.once('end', resolve);
            }),
            IMAP_OPERATION_TIMEOUT_MS,
            label,
            () => {
                try {
                    connection.end();
                } catch (err) {
                    console.error('[IMAP Sync] Error closing connection on timeout:', err.message);
                }
            }
        );

        return items.sort((left, right) => left.uid - right.uid);
    }

async function fetchSequenceRangeResilient({
        connection,
        getConnection,
        account,
        folderName,
        seqStart,
        seqEnd,
        uidContext = null,
        ingestContext = createIngestContext(),
        openBoxSafe,
        resetConnection,
        depth = 0,
    }) {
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
            if (typeof openBoxSafe === 'function') await openBoxSafe(folderName);
            const activeConnection = typeof getConnection === 'function' ? getConnection() : connection;
            return await this.fetchAndProcessSequenceRange({
                connection: activeConnection,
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
            if (typeof resetConnection === 'function') resetConnection();

            if (start === end) {
                try {
                    if (typeof openBoxSafe === 'function') await openBoxSafe(folderName);
                    const activeConnection = typeof getConnection === 'function' ? getConnection() : connection;
                    const outcome = await this.fetchHeaderOnlySequence({
                        connection: activeConnection,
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
                    if (typeof resetConnection === 'function') resetConnection();
                }
            }

            const mid = Math.floor((start + end) / 2);
            const left = await this.fetchSequenceRangeResilient({
                connection,
                account,
                folderName,
                seqStart: start,
                seqEnd: mid,
                uidContext,
                ingestContext,
                openBoxSafe,
                resetConnection,
                getConnection,
                depth: depth + 1,
            });
            const right = await this.fetchSequenceRangeResilient({
                connection,
                getConnection,
                account,
                folderName,
                seqStart: mid + 1,
                seqEnd: end,
                uidContext,
                ingestContext,
                openBoxSafe,
                resetConnection,
                depth: depth + 1,
            });
            return {
                processedCount: left.processedCount + right.processedCount,
                savedCount: left.savedCount + right.savedCount,
                outcomes: [...(left.outcomes || []), ...(right.outcomes || [])],
            };
        }
    }

async function fetchHeaderOnlySequence({
        connection,
        account,
        folderName,
        seq,
        uidContext = null,
        ingestContext = createIngestContext(),
    }) {
        const seqNumber = Number.parseInt(String(seq || 0), 10);
        if (!Number.isFinite(seqNumber) || seqNumber <= 0) {
            return { status: 'failed', uid: null, error: 'invalid_sequence' };
        }

        const fetchOptions = { bodies: ['HEADER'], markSeen: false };
        const label = `${account.email} ${folderName} fetch HEADER SEQ ${seqNumber}`;

        let uid = null;
        let headerRaw = null;

        await withTimeout(
            new Promise((resolve, reject) => {
                const fetch = connection.imap.seq.fetch(String(seqNumber), fetchOptions);

                fetch.on('message', (msg) => {
                    msg.on('attributes', (attrs) => {
                        uid = attrs?.uid || uid;
                    });

                    msg.on('body', (stream) => {
                        const chunks = [];
                        stream.on('data', (chunk) => chunks.push(chunk));
                        stream.once('end', () => {
                            headerRaw = Buffer.concat(chunks);
                        });
                    });

                    msg.once('end', () => {
                        uid = parsePositiveInteger(uid) || null;
                    });
                });

                fetch.once('error', reject);
                fetch.once('end', resolve);
            }),
            30000,
            label,
            () => {
                try {
                    connection.end();
                } catch (err) {
                    console.error('[IMAP Sync] Error closing connection on header timeout:', err.message);
                }
            }
        );

        if (!headerRaw) {
            return { status: 'failed', uid: parsePositiveInteger(uid), error: 'missing_header_raw' };
        }

        const parsedUid = parsePositiveInteger(uid);
        if (!parsedUid) {
            return { status: 'failed', uid: null, error: 'missing_uid' };
        }

        const raw = Buffer.concat([headerRaw, Buffer.from('\r\n\r\n')]);
        const item = {
            attributes: { uid: parsedUid },
            parts: [{ which: '', body: raw }],
        };

        return this.processMessageWithOutcome(item, account, folderName, {
            uidContext,
            ingestContext,
        });
    }

async function syncFolder(account, folderName = 'INBOX', mode = 'realtime', options = {}) {
        const accountId = account?.id;
        if (!accountId) {
            return { skipped: true, reason: 'account_removed' };
        }
        const normalizedFolder = this._normalizeFolderName(folderName);
        const accountSlot = this._tryAcquireAccountFetchSlot(accountId);
        if (!accountSlot) {
            return { skipped: true, reason: 'account_fetch_slot_busy', accountId, folder: normalizedFolder };
        }

        const folderLock = this._tryAcquireFolderLock(accountId, normalizedFolder);
        if (!folderLock) {
            accountSlot.release();
            return { skipped: true, reason: 'folder_lock_busy', accountId, folder: normalizedFolder };
        }

        let sourceMutationLock = null;
        const generationChangedFolders = new Set();
        try {
            sourceMutationLock = await this.acquireSourceAdvisoryLock(
                this.sourceMutationSequelize,
                getMailAccountSourceMutationLockName(accountId),
            );
            const operationalAccount = await findOperationalAccountByPk(accountId);
            if (!operationalAccount) {
                return { skipped: true, reason: 'account_removed' };
            }
            return await this._syncFolderWithSourceLock(
                operationalAccount,
                normalizedFolder,
                mode,
                {
                    ...options,
                    _onGenerationChangedFolder: (changedFolder) => {
                        generationChangedFolders.add(changedFolder);
                    },
                },
            );
        } finally {
            await sourceMutationLock?.release();
            folderLock.release();
            accountSlot.release();
            for (const changedFolder of generationChangedFolders) {
                this._clearBodyBackfillSkipsForFolder?.(accountId, changedFolder);
            }
        }
    }

async function _syncFolderWithSourceLock(account, normalizedFolder, mode, options) {
        let connection = null;
        const startedAt = Date.now();

        try {
            console.log(`[IMAP ${mode}] Syncing account id=${account.id} folder=${normalizedFolder}`);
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

            const ensureConnection = async () => {
                if (!connection) {
                    connection = await withTimeout(
                        createSafeImapConnection(config, account.email),
                        IMAP_OPERATION_TIMEOUT_MS,
                        `${account.email} connect ${account.imapHost}:${account.imapPort}`
                    );
                }
                return connection;
            };

            const openBoxSafe = async (targetFolder) => {
                await ensureConnection();
                try {
                    return await withTimeout(
                        connection.openBox(targetFolder),
                        IMAP_OPERATION_TIMEOUT_MS,
                        `${account.email} openBox ${targetFolder}`,
                        resetConnection
                    );
                } catch (err) {
                    resetConnection();
                    throw err;
                }
            };

            await ensureConnection();

            let statusTotal = 0;
            try {
                statusTotal = await withTimeout(
                    new Promise((resolve, reject) => {
                        connection.imap.status(normalizedFolder, (err, status) => {
                            if (err) return reject(err);
                            resolve(status.messages?.total || 0);
                        });
                    }),
                    IMAP_OPERATION_TIMEOUT_MS,
                    `${account.email} status ${normalizedFolder}`
                );
            } catch (err) {
                console.log(`[IMAP ${mode}] Status check failed for ${normalizedFolder}:`, err.message);
            }

            const boxInfo = await openBoxSafe(normalizedFolder) || {};
            const boxTotal = boxInfo.messages?.total || 0;
            const totalMessages = statusTotal > 0 ? Math.max(statusTotal, boxTotal) : boxTotal;

            const state = await this.loadSyncState();
            const folderState = this.getFolderSyncState(state, account.id, normalizedFolder);
            folderState.lastError = null;
            folderState.lastRunAt = new Date().toISOString();

            const uidMetadata = normalizeFolderUidMetadata(boxInfo, account);
            const preRunState = capturePreRunSyncState(folderState, uidMetadata);
            const uidContext = this.prepareFolderUidState(folderState, uidMetadata, totalMessages);
            if (uidContext?.generationChanged) {
                if (typeof options?._onGenerationChangedFolder === 'function') {
                    options._onGenerationChangedFolder(normalizedFolder);
                } else {
                    setImmediate(() => {
                        this._clearBodyBackfillSkipsForFolder?.(account.id, normalizedFolder);
                    });
                }
            }
            const source = normalizeIngestSource(options?.source);
            let processedCount = 0;
            let savedCount = 0;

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

                console.log(`[IMAP ${mode}] UID tail recovery: UID ${tailWindow.windowStart}-${tailWindow.windowEnd}`);
                const uidResult = await this.fetchAndProcessUidRange({
                    connection,
                    account,
                    folderName: normalizedFolder,
                    windowStart: tailWindow.windowStart,
                    windowEnd: tailWindow.windowEnd,
                    uidContext,
                    ingestContext: tailIngestContext,
                });
                processedCount += uidResult.processedCount;
                savedCount += uidResult.savedCount;
                this.applyUidSearchResult(folderState, uidResult);
            }

            if (totalMessages <= 0) {
                folderState.latestSeqSynced = 0;
                folderState.backfillNextSeq = 0;
                folderState.fullyBackfilled = true;
                await this.saveFolderSyncState(account.id, normalizedFolder, folderState);
                return {
                    skipped: false,
                    accountId: account.id,
                    email: account.email,
                    folder: normalizedFolder,
                    totalMessages: 0,
                    processed: processedCount,
                    saved: savedCount,
                    durationMs: Date.now() - startedAt,
                };
            }

            if (!Number.isFinite(folderState.latestSeqSynced)) folderState.latestSeqSynced = 0;
            if (folderState.latestSeqSynced > totalMessages) folderState.latestSeqSynced = totalMessages;

            const requestedNewPerRun = Number.parseInt(String(options.maxNewMessages || ''), 10);
            const effectiveNewPerRun = this.clamp(
                Number.isFinite(requestedNewPerRun) && requestedNewPerRun > 0 ? requestedNewPerRun : NEW_MESSAGES_PER_RUN,
                1,
                MAX_QUEUED_NEW_MESSAGES
            );

            const latestSeq = totalMessages;
            let windowStart = null;
            let windowEnd = null;
            let ingestContext = createHistoricalIngestContext(source, 'baseline');

            if (!folderState.latestSeqSynced || folderState.latestSeqSynced <= 0) {
                windowStart = Math.max(1, latestSeq - effectiveNewPerRun + 1);
                windowEnd = latestSeq;
            } else if (folderState.latestSeqSynced < latestSeq) {
                windowStart = folderState.latestSeqSynced + 1;
                windowEnd = Math.min(latestSeq, windowStart + effectiveNewPerRun - 1);
                ingestContext = preRunState.hasStableSeqBaseline
                    ? createLiveIngestContext(source, 'live_seq_tail')
                    : createHistoricalIngestContext(source, 'baseline');
            } else if (options.skipOverlapScan === false) {
                const overlap = this.clamp(Math.min(INCREMENTAL_OVERLAP_MESSAGES, effectiveNewPerRun), 0, MAX_QUEUED_NEW_MESSAGES);
                if (overlap > 0 && latestSeq > 1) {
                    windowStart = Math.max(1, latestSeq - overlap + 1);
                    windowEnd = latestSeq;
                    ingestContext = createHistoricalIngestContext(source, 'overlap');
                }
            }

            if (windowStart && windowEnd) {
                console.log(`[IMAP ${mode}] Bounded ${normalizedFolder} sync: SEQ ${windowStart}-${windowEnd}`);
                const result = await this.fetchSequenceRangeResilient({
                    connection,
                    account,
                    folderName: normalizedFolder,
                    seqStart: windowStart,
                    seqEnd: windowEnd,
                    uidContext,
                    ingestContext,
                    getConnection: () => connection,
                    openBoxSafe,
                    resetConnection,
                });
                processedCount += result.processedCount;
                savedCount += result.savedCount;
                if (windowEnd > folderState.latestSeqSynced) {
                    folderState.latestSeqSynced = windowEnd;
                }
            }

            folderState.lastTotalMessages = totalMessages;
            folderState.realtimeIncomplete = folderState.latestSeqSynced < totalMessages;
            await this.saveFolderSyncState(account.id, normalizedFolder, folderState);

            const durationMs = Date.now() - startedAt;
            console.log(`[IMAP ${mode}] account id=${account.id} folder=${normalizedFolder}: processed=${processedCount}, saved=${savedCount}, duration=${durationMs}ms`);
            return {
                skipped: false,
                accountId: account.id,
                email: account.email,
                folder: normalizedFolder,
                totalMessages,
                processed: processedCount,
                saved: savedCount,
                durationMs,
            };
        } catch (error) {
            console.error(`[IMAP ${mode}] account id=${account.id} folder=${normalizedFolder} failed:`, error.message);
            const state = await this.loadSyncState();
            const folderState = this.getFolderSyncState(state, account.id, normalizedFolder);
            folderState.lastError = error.message;
            folderState.lastRunAt = new Date().toISOString();
            await this.saveFolderSyncState(account.id, normalizedFolder, folderState);
            return { skipped: false, accountId: account.id, email: account.email, folder: normalizedFolder, error: error.message };
        } finally {
            closeSafeImapConnection(connection);
        }
    }

/**
 * Enqueue a sync request for an account with priority
 * @param {Object} account - Mail account to sync
 * @param {number} priority - Priority level (higher = more urgent). Default: 0 (normal), 10 (IDLE triggered)
 * @param {Object} options - Sync options
 * @returns {boolean} - True if enqueued, false if already in queue with higher priority
 */
function enqueueSync(account, priority = 0, options = {}) {
        if (!account || !account.id) {
            console.warn('[IMAP Sync Queue] Invalid account, skipping enqueue');
            return false;
        }

        if (this._isRealtimeInboxRequest(priority, options)) {
            return this.enqueueRealtimeSync(account, priority, options);
        }

        const accountId = account.id;
        const existing = this._syncQueue.get(accountId);

        // Preserve newer IDLE notifications by merging same-account queued work.
        if (existing && existing.priority >= priority) {
            existing.options = mergeSyncOptions(existing.options, options);
            console.log(`[IMAP Sync Queue] Account id=${account.id} already queued with priority ${existing.priority}, merged request (requested: ${priority})`);
            return false;
        }

        // Enqueue or update with higher priority
        this._syncQueue.set(accountId, {
            account,
            priority,
            options: existing ? mergeSyncOptions(existing.options, options) : options,
            enqueuedAt: Date.now(),
        });

        console.log(`[IMAP Sync Queue] Enqueued account id=${account.id} priority=${priority} queue=${this._syncQueue.size}`);

        // Trigger queue processing if not already running
        if (!this._processingQueue && !this.syncInProgress) {
            setImmediate(() => this._processQueue());
        }

        return true;
    }

/**
 * Process the sync queue
 * Processes accounts in priority order (highest first)
 */
async function _processQueue() {
        if (this._processingQueue) {
            console.log('[IMAP Sync Queue] Queue processing already in progress');
            return;
        }

        if (this._syncQueue.size === 0) {
            return;
        }

        this._processingQueue = true;
        let yieldedForRealtime = false;

        try {
            while (this._syncQueue.size > 0) {
                // Sort by priority (descending) and enqueuedAt (ascending for same priority)
                const entries = Array.from(this._syncQueue.entries())
                    .sort((a, b) => {
                        const priorityDiff = b[1].priority - a[1].priority;
                        if (priorityDiff !== 0) return priorityDiff;
                        return a[1].enqueuedAt - b[1].enqueuedAt;
                    });

                const candidate = entries.find(([accountId]) => !this._shouldYieldMaintenanceForRealtime(accountId));
                if (!candidate) {
                    console.log('[IMAP Sync Queue] Yielding maintenance because all queued accounts have realtime INBOX pending/running');
                    yieldedForRealtime = true;
                    break;
                }

                const [accountId, { account, priority, options }] = candidate;
                this._syncQueue.delete(accountId);
                this._recordMaintenanceAttempt(accountId);

                console.log(`[IMAP Sync Queue] Processing account id=${account.id} priority=${priority} remaining=${this._syncQueue.size}`);

                try {
                    await this.syncAccount(account, { ...options, _skipLock: false });
                } catch (err) {
                    console.error(`[IMAP Sync Queue] Failed to sync account id=${account.id}:`, err.message || err);
                    // Continue with next account
                }
            }

            console.log('[IMAP Sync Queue] ✅ Queue processing completed');
        } catch (err) {
            console.error('[IMAP Sync Queue] Queue processing error:', err.message || err);
        } finally {
            this._processingQueue = false;

            // If new items were added during processing, process them
            if (this._syncQueue.size > 0 && !this.syncInProgress) {
                setTimeout(() => this._processQueue(), yieldedForRealtime ? IMAP_REALTIME_RETRY_DELAY_MS : 0);
            }
        }
    }

module.exports = {
    fetchAndProcessUidRange,
    fetchAndProcessSequenceRange,
    fetchSequenceUidPage,
    fetchSequenceRangeResilient,
    fetchHeaderOnlySequence,
    syncFolder,
    _syncFolderWithSourceLock,
    enqueueSync,
    _processQueue,
};
