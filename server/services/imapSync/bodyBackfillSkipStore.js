'use strict';

const {
    BODY_FETCH_PERMANENT_SKIP_TTL_MS,
    BODY_FETCH_SKIP_CONFIRM_DELAY_MS,
    BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
    parsePositiveInteger,
} = require('./shared.js');

const BODY_BACKFILL_SKIP_KEY_PREFIX = 'body-backfill:skip:v1:';
const BODY_BACKFILL_SKIP_SCHEMA_VERSION = 1;

function buildBodyBackfillSkipKey(emailId) {
    const id = parsePositiveInteger(emailId);
    if (!id) return null;
    return `${BODY_BACKFILL_SKIP_KEY_PREFIX}${id}`;
}

function isPostgresSequelize(sequelize) {
    return Boolean(
        sequelize
        && typeof sequelize.query === 'function'
        && typeof sequelize.getDialect === 'function'
        && sequelize.getDialect() === 'postgres'
    );
}

function normalizeNullableText(value) {
    if (value === null || value === undefined) return null;
    const text = String(value);
    return text.length > 0 ? text : null;
}

function normalizeNullablePositiveInt(value) {
    return parsePositiveInteger(value);
}

function normalizeClaimSnapshot(claim) {
    if (!claim) {
        return {
            claimPresent: false,
            claimMailboxFingerprint: null,
            claimUidValidity: null,
        };
    }
    if (claim.claimPresent === false) {
        return {
            claimPresent: false,
            claimMailboxFingerprint: null,
            claimUidValidity: null,
        };
    }
    return {
        claimPresent: true,
        claimMailboxFingerprint: normalizeNullableText(
            claim.claimMailboxFingerprint !== undefined ? claim.claimMailboxFingerprint : claim.mailboxFingerprint,
        ),
        claimUidValidity: normalizeNullablePositiveInt(
            claim.claimUidValidity !== undefined ? claim.claimUidValidity : claim.uidValidity,
        ),
    };
}

function hasSameClaimSnapshot(a, b) {
    const left = normalizeClaimSnapshot(a);
    const right = normalizeClaimSnapshot(b);
    return (
        Boolean(left.claimPresent) === Boolean(right.claimPresent)
        && left.claimMailboxFingerprint === right.claimMailboxFingerprint
        && left.claimUidValidity === right.claimUidValidity
    );
}

function isGenerationStaleAgainstClaim({ currentClaim, capturedClaimSnapshot, mailboxFingerprint, uidValidity }) {
    const normalizedCurrent = normalizeClaimSnapshot(currentClaim);
    if (capturedClaimSnapshot !== undefined) {
        return !hasSameClaimSnapshot(normalizedCurrent, capturedClaimSnapshot);
    }
    if (!normalizedCurrent.claimPresent) return false;
    const expectedFp = normalizeNullableText(mailboxFingerprint);
    const expectedUv = normalizeNullablePositiveInt(uidValidity);
    if (expectedFp && normalizedCurrent.claimMailboxFingerprint && normalizedCurrent.claimMailboxFingerprint !== expectedFp) {
        return true;
    }
    if (expectedUv && normalizedCurrent.claimUidValidity && normalizedCurrent.claimUidValidity !== expectedUv) {
        return true;
    }
    return false;
}

function hasSameSourceIdentity(existing, candidate) {
    if (!existing || existing.v !== BODY_BACKFILL_SKIP_SCHEMA_VERSION) return false;
    return (
        Number(existing.accountId) === Number(candidate.accountId)
        && String(existing.folder || '') === String(candidate.folder || '')
        && normalizeNullablePositiveInt(existing.imapUid) === normalizeNullablePositiveInt(candidate.imapUid)
        && normalizeNullableText(existing.mailboxFingerprint) === normalizeNullableText(candidate.mailboxFingerprint)
        && normalizeNullablePositiveInt(existing.uidValidity) === normalizeNullablePositiveInt(candidate.uidValidity)
        && Boolean(existing.claimPresent) === Boolean(candidate.claimPresent)
        && normalizeNullableText(existing.claimMailboxFingerprint) === normalizeNullableText(candidate.claimMailboxFingerprint)
        && normalizeNullablePositiveInt(existing.claimUidValidity) === normalizeNullablePositiveInt(candidate.claimUidValidity)
    );
}

function isRecordExcludedForEmail(record, { email, claimSnapshot = null, nowMs = Date.now(), expiresMs = null } = {}) {
    if (!record || record.v !== BODY_BACKFILL_SKIP_SCHEMA_VERSION || !email) return false;
    const effectiveExpiresMs = Number.isFinite(expiresMs)
        ? expiresMs
        : (record.expiresAt ? Date.parse(record.expiresAt) : NaN);
    if (!Number.isFinite(effectiveExpiresMs) || effectiveExpiresMs <= nowMs) return false;

    if (Number(record.accountId) !== Number(email.accountId)) return false;
    if (String(record.folder || '') !== String(email.folder || '')) return false;
    if (normalizeNullablePositiveInt(record.imapUid) !== normalizeNullablePositiveInt(email.imapUid)) return false;

    const normalizedClaim = normalizeClaimSnapshot(claimSnapshot);
    if (Boolean(record.claimPresent) !== Boolean(normalizedClaim.claimPresent)) return false;
    if (normalizedClaim.claimPresent) {
        if (normalizeNullableText(record.claimMailboxFingerprint) !== normalizedClaim.claimMailboxFingerprint) return false;
        if (normalizeNullablePositiveInt(record.claimUidValidity) !== normalizedClaim.claimUidValidity) return false;
    }

    if (record.state === 'skipped') return true;
    if (record.state === 'pending_confirm') {
        const retryAfterMs = record.retryAfter ? Date.parse(record.retryAfter) : NaN;
        return Number.isFinite(retryAfterMs) && retryAfterMs > nowMs;
    }
    return false;
}

function computeNextSkipRecord(existingRow, {
    emailId,
    accountId,
    folder,
    imapUid = null,
    mailboxFingerprint = null,
    uidValidity = null,
    claimSnapshot = null,
    code,
    immediateSkip = false,
    nowMs = Date.now(),
    confirmDelayMs = BODY_FETCH_SKIP_CONFIRM_DELAY_MS,
    confirmWindowMs = BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
    skipTtlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS,
} = {}) {
    if (!Number.isFinite(skipTtlMs) || skipTtlMs <= 0) return null;
    const id = parsePositiveInteger(emailId);
    const parsedAccountId = parsePositiveInteger(accountId);
    if (!id || !parsedAccountId) return null;

    const nowIso = new Date(nowMs).toISOString();
    const normalizedClaim = normalizeClaimSnapshot(claimSnapshot);
    const baseIdentity = {
        emailId: id,
        accountId: parsedAccountId,
        folder: String(folder || ''),
        imapUid: normalizeNullablePositiveInt(imapUid),
        mailboxFingerprint: normalizeNullableText(mailboxFingerprint),
        uidValidity: normalizeNullablePositiveInt(uidValidity),
        claimPresent: normalizedClaim.claimPresent,
        claimMailboxFingerprint: normalizedClaim.claimMailboxFingerprint,
        claimUidValidity: normalizedClaim.claimUidValidity,
    };

    const existing = existingRow?.value && Number.isFinite(existingRow.expiresMs) && existingRow.expiresMs > nowMs
        ? existingRow.value
        : null;
    const sameSource = hasSameSourceIdentity(existing, baseIdentity);

    if (immediateSkip) {
        const strikes = sameSource ? (Number(existing.strikes) || 0) + 1 : 1;
        const expiresMs = nowMs + skipTtlMs;
        return {
            expiresMs,
            value: {
                v: BODY_BACKFILL_SKIP_SCHEMA_VERSION,
                ...baseIdentity,
                state: 'skipped',
                strikes,
                code: String(code || ''),
                firstFailedAt: sameSource ? (existing.firstFailedAt || nowIso) : nowIso,
                lastFailedAt: nowIso,
                retryAfter: null,
                expiresAt: new Date(expiresMs).toISOString(),
            },
        };
    }

    const effectiveConfirmDelayMs = Math.max(0, Number.isFinite(confirmDelayMs) ? confirmDelayMs : BODY_FETCH_SKIP_CONFIRM_DELAY_MS);
    const effectiveConfirmWindowMs = Math.max(
        effectiveConfirmDelayMs + 1000,
        Number.isFinite(confirmWindowMs) ? confirmWindowMs : BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
    );

    if (!sameSource) {
        const retryAfterMs = nowMs + effectiveConfirmDelayMs;
        const expiresMs = nowMs + effectiveConfirmWindowMs;
        return {
            expiresMs,
            value: {
                v: BODY_BACKFILL_SKIP_SCHEMA_VERSION,
                ...baseIdentity,
                state: 'pending_confirm',
                strikes: 1,
                code: String(code || ''),
                firstFailedAt: nowIso,
                lastFailedAt: nowIso,
                retryAfter: new Date(retryAfterMs).toISOString(),
                expiresAt: new Date(expiresMs).toISOString(),
            },
        };
    }

    if (existing.state === 'pending_confirm') {
        const existingRetryAfterMs = existing.retryAfter ? Date.parse(existing.retryAfter) : 0;
        if (Number.isFinite(existingRetryAfterMs) && nowMs < existingRetryAfterMs) {
            const expiresMs = Math.max(existingRow.expiresMs, nowMs + effectiveConfirmWindowMs);
            return {
                expiresMs,
                value: {
                    v: BODY_BACKFILL_SKIP_SCHEMA_VERSION,
                    ...baseIdentity,
                    state: 'pending_confirm',
                    strikes: Number(existing.strikes) || 1,
                    code: String(code || ''),
                    firstFailedAt: existing.firstFailedAt || nowIso,
                    lastFailedAt: nowIso,
                    retryAfter: existing.retryAfter,
                    expiresAt: new Date(expiresMs).toISOString(),
                },
            };
        }

        const strikes = (Number(existing.strikes) || 1) + 1;
        const expiresMs = nowMs + skipTtlMs;
        return {
            expiresMs,
            value: {
                v: BODY_BACKFILL_SKIP_SCHEMA_VERSION,
                ...baseIdentity,
                state: 'skipped',
                strikes,
                code: String(code || ''),
                firstFailedAt: existing.firstFailedAt || nowIso,
                lastFailedAt: nowIso,
                retryAfter: null,
                expiresAt: new Date(expiresMs).toISOString(),
            },
        };
    }

    const strikes = (Number(existing.strikes) || 2) + 1;
    const expiresMs = nowMs + skipTtlMs;
    return {
        expiresMs,
        value: {
            v: BODY_BACKFILL_SKIP_SCHEMA_VERSION,
            ...baseIdentity,
            state: 'skipped',
            strikes,
            code: String(code || ''),
            firstFailedAt: existing.firstFailedAt || nowIso,
            lastFailedAt: nowIso,
            retryAfter: null,
            expiresAt: new Date(expiresMs).toISOString(),
        },
    };
}

function buildSqlExcludeExpression() {
    return `NOT EXISTS (
        SELECT 1 FROM mail_ephemeral me
        WHERE me.key = ('${BODY_BACKFILL_SKIP_KEY_PREFIX}' || "Email"."id"::text)
          AND me.expires > now()
          AND me.value->>'v' = '${BODY_BACKFILL_SKIP_SCHEMA_VERSION}'
          AND me.value->>'accountId' = "Email"."accountId"::text
          AND me.value->>'folder' = "Email"."folder"
          AND COALESCE(me.value->>'imapUid', '') = COALESCE("Email"."imapUid"::text, '')
          AND (
              (
                  COALESCE((me.value->>'claimPresent')::boolean, false) = false
                  AND NOT EXISTS (
                      SELECT 1 FROM "EmailImapUidClaims" c
                      WHERE c."emailId" = "Email"."id"
                        AND c."accountId" = "Email"."accountId"
                        AND c."folder" = "Email"."folder"
                  )
              )
              OR EXISTS (
                  SELECT 1 FROM (
                      SELECT c."mailboxFingerprint", c."uidValidity"
                      FROM "EmailImapUidClaims" c
                      WHERE c."emailId" = "Email"."id"
                        AND c."accountId" = "Email"."accountId"
                        AND c."folder" = "Email"."folder"
                      ORDER BY c."updatedAt" DESC, c."id" DESC
                      LIMIT 1
                  ) latest_claim
                  WHERE COALESCE((me.value->>'claimPresent')::boolean, false) = true
                    AND COALESCE(latest_claim."mailboxFingerprint", '') = COALESCE(me.value->>'claimMailboxFingerprint', '')
                    AND COALESCE(latest_claim."uidValidity"::text, '') = COALESCE(me.value->>'claimUidValidity', '')
              )
          )
          AND (
              me.value->>'state' = 'skipped'
              OR (
                  me.value->>'state' = 'pending_confirm'
                  AND me.value->>'retryAfter' IS NOT NULL
                  AND (me.value->>'retryAfter')::timestamptz > now()
              )
          )
    )`;
}

async function loadLatestClaimSnapshotPg({ sequelize, transaction, emailId, accountId, folder }) {
    const [rows] = await sequelize.query(
        `SELECT "mailboxFingerprint", "uidValidity"
         FROM "EmailImapUidClaims"
         WHERE "emailId" = $1 AND "accountId" = $2 AND "folder" = $3
         ORDER BY "updatedAt" DESC, "id" DESC
         LIMIT 1`,
        {
            bind: [Number(emailId), Number(accountId), String(folder || '')],
            transaction,
        },
    );
    return normalizeClaimSnapshot(rows?.[0] || null);
}

async function loadCurrentEmailLocationPg({ sequelize, transaction, emailId }) {
    const [rows] = await sequelize.query(
        `SELECT "accountId", "folder", "imapUid"
         FROM "Emails"
         WHERE "id" = $1
         LIMIT 1`,
        {
            bind: [Number(emailId)],
            transaction,
        },
    );
    return rows?.[0] || null;
}

function isEmailLocationChanged(currentRow, { accountId, folder, imapUid }) {
    if (!currentRow) return false;
    return (
        Number(currentRow.accountId) !== Number(accountId)
        || String(currentRow.folder || '') !== String(folder || '')
        || normalizeNullablePositiveInt(currentRow.imapUid) !== normalizeNullablePositiveInt(imapUid)
    );
}

function createPostgresBodyBackfillSkipStore() {
    return {
        buildSqlExcludeCondition({ sequelize, ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return null;
            if (!isPostgresSequelize(sequelize) || typeof sequelize.literal !== 'function') return null;
            return sequelize.literal(buildSqlExcludeExpression());
        },

        async filterExcludedEmails({ emails = [] } = {}) {
            // PostgreSQL enforces exclusion in SQL before LIMIT via buildSqlExcludeCondition.
            return emails;
        },

        async recordFailure({
            sequelize,
            emailId,
            accountId,
            folder,
            imapUid = null,
            mailboxFingerprint = null,
            uidValidity = null,
            claimSnapshot,
            code,
            immediateSkip = false,
            currentTime = Date.now(),
            confirmDelayMs = BODY_FETCH_SKIP_CONFIRM_DELAY_MS,
            confirmWindowMs = BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
            skipTtlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS,
        } = {}) {
            if (!Number.isFinite(skipTtlMs) || skipTtlMs <= 0) return null;
            if (!isPostgresSequelize(sequelize)) return null;
            const key = buildBodyBackfillSkipKey(emailId);
            if (!key) return null;

            const nowMs = new Date(currentTime).getTime();

            const execute = async (transaction) => {
                const currentLocation = await loadCurrentEmailLocationPg({
                    sequelize,
                    transaction,
                    emailId,
                });
                const currentClaim = await loadLatestClaimSnapshotPg({
                    sequelize,
                    transaction,
                    emailId,
                    accountId,
                    folder,
                });
                const stale = isEmailLocationChanged(currentLocation, { accountId, folder, imapUid })
                    || isGenerationStaleAgainstClaim({
                        currentClaim,
                        capturedClaimSnapshot: claimSnapshot,
                        mailboxFingerprint,
                        uidValidity,
                    });
                if (stale) {
                    await sequelize.query('DELETE FROM mail_ephemeral WHERE key = $1', {
                        bind: [key],
                        transaction,
                    });
                    return null;
                }

                const [existingRows] = await sequelize.query(
                    'SELECT value, expires FROM mail_ephemeral WHERE key = $1 FOR UPDATE',
                    {
                        bind: [key],
                        transaction,
                    },
                );
                const rawRow = existingRows?.[0] || null;
                const existingRow = rawRow
                    ? {
                        value: rawRow.value,
                        expiresMs: rawRow.expires ? new Date(rawRow.expires).getTime() : NaN,
                    }
                    : null;

                const next = computeNextSkipRecord(existingRow, {
                    emailId,
                    accountId,
                    folder,
                    imapUid,
                    mailboxFingerprint,
                    uidValidity,
                    claimSnapshot: currentClaim,
                    code,
                    immediateSkip,
                    nowMs,
                    confirmDelayMs,
                    confirmWindowMs,
                    skipTtlMs,
                });
                if (!next) return null;

                await sequelize.query(
                    `INSERT INTO mail_ephemeral (key, value, expires)
                     VALUES ($1, $2::jsonb, $3::timestamptz)
                     ON CONFLICT (key) DO UPDATE
                     SET value = EXCLUDED.value, expires = EXCLUDED.expires`,
                    {
                        bind: [key, JSON.stringify(next.value), new Date(next.expiresMs).toISOString()],
                        transaction,
                    },
                );
                return next.value;
            };

            if (typeof sequelize.transaction === 'function') {
                return sequelize.transaction(execute);
            }
            return execute(undefined);
        },

        async clearSkipped({ sequelize, emailId, ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
            if (!isPostgresSequelize(sequelize)) return false;
            const key = buildBodyBackfillSkipKey(emailId);
            if (!key) return false;
            await sequelize.query('DELETE FROM mail_ephemeral WHERE key = $1', {
                bind: [key],
            });
            return true;
        },

        // Known cost boundary: mail_ephemeral only has indexes on (key) and (expires), not on value->>'accountId'.
        // Account-level and folder-generation clears only run on rare lifecycle/UIDVALIDITY transitions over this
        // small ephemeral coordination table, so scanning the prefix is negligible without an extra JSONB index.
        async clearSkippedForAccount({ sequelize, accountId, ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
            if (!isPostgresSequelize(sequelize)) return false;
            const id = parsePositiveInteger(accountId);
            if (!id) return false;
            await sequelize.query(
                `DELETE FROM mail_ephemeral
                 WHERE key LIKE $1
                   AND value->>'accountId' = $2`,
                {
                    bind: [`${BODY_BACKFILL_SKIP_KEY_PREFIX}%`, String(id)],
                },
            );
            return true;
        },

        async clearSkippedForFolder({ sequelize, accountId, folder, ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
            if (!isPostgresSequelize(sequelize)) return false;
            const id = parsePositiveInteger(accountId);
            const folderName = String(folder || '').trim();
            if (!id || !folderName) return false;
            await sequelize.query(
                `DELETE FROM mail_ephemeral
                 WHERE key LIKE $1
                   AND value->>'accountId' = $2
                   AND value->>'folder' = $3`,
                {
                    bind: [`${BODY_BACKFILL_SKIP_KEY_PREFIX}%`, String(id), folderName],
                },
            );
            return true;
        },
    };
}

function createInMemoryBodyBackfillSkipStore({ getLatestClaim } = {}) {
    const rows = new Map();

    return {
        _rows: rows,

        buildSqlExcludeCondition() {
            return null;
        },

        async filterExcludedEmails({ emails = [], currentTime = Date.now(), ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return emails;
            const nowMs = new Date(currentTime).getTime();
            const kept = [];
            for (const email of emails) {
                const key = buildBodyBackfillSkipKey(email?.id);
                const row = key ? rows.get(key) : null;
                if (!row) {
                    kept.push(email);
                    continue;
                }
                if (row.expiresMs <= nowMs) {
                    rows.delete(key);
                    kept.push(email);
                    continue;
                }
                const claim = typeof getLatestClaim === 'function' ? await getLatestClaim(email) : null;
                if (!isRecordExcludedForEmail(row.value, {
                    email,
                    claimSnapshot: claim,
                    nowMs,
                    expiresMs: row.expiresMs,
                })) {
                    kept.push(email);
                }
            }
            return kept;
        },

        async recordFailure({
            emailId,
            accountId,
            folder,
            imapUid = null,
            mailboxFingerprint = null,
            uidValidity = null,
            claimSnapshot,
            code,
            immediateSkip = false,
            currentTime = Date.now(),
            confirmDelayMs = BODY_FETCH_SKIP_CONFIRM_DELAY_MS,
            confirmWindowMs = BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
            skipTtlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS,
        } = {}) {
            if (!Number.isFinite(skipTtlMs) || skipTtlMs <= 0) return null;
            const key = buildBodyBackfillSkipKey(emailId);
            if (!key) return null;
            const nowMs = new Date(currentTime).getTime();
            const hasLiveClaimLookup = typeof getLatestClaim === 'function';
            const currentClaim = hasLiveClaimLookup
                ? normalizeClaimSnapshot(await getLatestClaim({ id: emailId, accountId, folder }))
                : normalizeClaimSnapshot(claimSnapshot);
            if (hasLiveClaimLookup && isGenerationStaleAgainstClaim({
                currentClaim,
                capturedClaimSnapshot: claimSnapshot,
                mailboxFingerprint,
                uidValidity,
            })) {
                rows.delete(key);
                return null;
            }
            const next = computeNextSkipRecord(rows.get(key) || null, {
                emailId,
                accountId,
                folder,
                imapUid,
                mailboxFingerprint,
                uidValidity,
                claimSnapshot: currentClaim,
                code,
                immediateSkip,
                nowMs,
                confirmDelayMs,
                confirmWindowMs,
                skipTtlMs,
            });
            if (!next) return null;
            rows.set(key, next);
            return next.value;
        },

        async clearSkipped({ emailId, ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
            const key = buildBodyBackfillSkipKey(emailId);
            if (!key) return false;
            return rows.delete(key);
        },

        async clearSkippedForAccount({ accountId, ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
            const id = parsePositiveInteger(accountId);
            if (!id) return false;
            for (const [key, row] of rows.entries()) {
                if (Number(row?.value?.accountId) === id) {
                    rows.delete(key);
                }
            }
            return true;
        },

        async clearSkippedForFolder({ accountId, folder, ttlMs = BODY_FETCH_PERMANENT_SKIP_TTL_MS } = {}) {
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
            const id = parsePositiveInteger(accountId);
            const folderName = String(folder || '').trim();
            if (!id || !folderName) return false;
            for (const [key, row] of rows.entries()) {
                if (Number(row?.value?.accountId) === id && String(row?.value?.folder || '') === folderName) {
                    rows.delete(key);
                }
            }
            return true;
        },
    };
}

const defaultBodyBackfillSkipStore = createPostgresBodyBackfillSkipStore();

module.exports = {
    BODY_BACKFILL_SKIP_KEY_PREFIX,
    BODY_BACKFILL_SKIP_SCHEMA_VERSION,
    buildBodyBackfillSkipKey,
    computeNextSkipRecord,
    createInMemoryBodyBackfillSkipStore,
    createPostgresBodyBackfillSkipStore,
    defaultBodyBackfillSkipStore,
    isPostgresSequelize,
};
