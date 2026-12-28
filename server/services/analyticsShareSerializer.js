'use strict';

const crypto = require('crypto');

const SHARE_TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SHARE_TOKEN_LENGTH = 24; // 62^24 ≈ 142.9 bits of cryptographic entropy
const SHARE_EXPIRY_ALLOWED_DAYS = Object.freeze([1, 7, 30]);
const DEFAULT_SHARE_EXPIRY_DAYS = 7;

function generateSecureShareToken() {
    return Array.from({ length: SHARE_TOKEN_LENGTH }, () => (
        SHARE_TOKEN_ALPHABET[crypto.randomInt(SHARE_TOKEN_ALPHABET.length)]
    )).join('');
}

function parseShareExpiryDays(value) {
    if (value === undefined || value === null || value === '') {
        return DEFAULT_SHARE_EXPIRY_DAYS;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || !SHARE_EXPIRY_ALLOWED_DAYS.includes(parsed)) {
        const error = new Error('有效期仅支持 1 天、7 天或 30 天');
        error.statusCode = 400;
        error.code = 'INVALID_SHARE_EXPIRY_DAYS';
        throw error;
    }
    return parsed;
}

function toIsoOrNull(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toTimestampMs(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    const ms = date.getTime();
    return Number.isFinite(ms) ? ms : null;
}

function buildShareState(report, { canManage = false, now = new Date() } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const token = report?.shareToken ? String(report.shareToken) : null;
    const expiresAtMs = toTimestampMs(report?.shareExpiresAt);
    const expiresAt = toIsoOrNull(report?.shareExpiresAt);
    const revokedAt = toIsoOrNull(report?.shareRevokedAt);

    const isRevoked = revokedAt !== null;
    const isExpired = !isRevoked && expiresAtMs !== null && expiresAtMs <= nowMs;
    const isActive = Boolean(!isRevoked && token && expiresAtMs !== null && expiresAtMs > nowMs);

    return {
        active: isActive,
        expired: isExpired,
        expiresAt: isRevoked ? null : expiresAt,
        revokedAt,
        shareToken: isActive && canManage ? token : null,
        shareUrl: isActive && canManage ? `/share/${token}` : null,
    };
}

function safeFiniteNumber(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
}

function safeOptionalFiniteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

function sanitizeOverallDedupeBucket(raw) {
    if (!raw || typeof raw !== 'object') {
        return {
            uniqueSenders: 0,
            repeatSenderCount: 0,
            extraRepeatEmails: 0,
        };
    }
    return {
        uniqueSenders: safeFiniteNumber(raw.uniqueSenders),
        repeatSenderCount: safeFiniteNumber(raw.repeatSenderCount),
        extraRepeatEmails: safeFiniteNumber(raw.extraRepeatEmails),
    };
}

function sanitizeOverallDedupeAllowlist(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    // Matches CategoryStatsTable OverallDedupe ({ current, previous }) and drops any sender lists.
    return {
        current: sanitizeOverallDedupeBucket(raw.current),
        previous: sanitizeOverallDedupeBucket(raw.previous),
    };
}

const SHARED_ANALYSIS_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/**
 * Defense-in-depth scrubbing for shared report narrative text:
 * redacts any accidental customer email addresses while preserving the report narrative.
 */
function sanitizeSharedAnalysisText(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(SHARED_ANALYSIS_EMAIL_RE, '[已脱敏邮箱]');
}

function sanitizeDedupeStatsAllowlist(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    // Strict allowlist: ONLY aggregate counts; explicitly drops currentTopRepeatSenders,
    // previousTopRepeatSenders, topRepeatSenders, and any raw sender email addresses.
    return {
        currentUniqueSenders: safeFiniteNumber(raw.currentUniqueSenders),
        previousUniqueSenders: safeFiniteNumber(raw.previousUniqueSenders),
        currentRepeatSenderCount: safeFiniteNumber(raw.currentRepeatSenderCount),
        previousRepeatSenderCount: safeFiniteNumber(raw.previousRepeatSenderCount),
        currentEmailsFromRepeatSenders: safeFiniteNumber(raw.currentEmailsFromRepeatSenders),
        previousEmailsFromRepeatSenders: safeFiniteNumber(raw.previousEmailsFromRepeatSenders),
        currentExtraRepeatEmails: safeFiniteNumber(raw.currentExtraRepeatEmails),
        previousExtraRepeatEmails: safeFiniteNumber(raw.previousExtraRepeatEmails),
    };
}

function sanitizeRetentionStatsAllowlist(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    return {
        totalUsers: safeFiniteNumber(raw.totalUsers),
        directDisputeUsers: safeFiniteNumber(raw.directDisputeUsers),
        retainableUsers: safeFiniteNumber(raw.retainableUsers),
        retainedUsers: safeFiniteNumber(raw.retainedUsers),
        lostUsers: safeFiniteNumber(raw.lostUsers),
        retentionRate: typeof raw.retentionRate === 'string' ? raw.retentionRate : 'N/A',
    };
}

/**
 * Strict allowlist serializer for GET /api/analytics/share/:token `reportData`.
 * Only keeps aggregate metrics rendered by ShareReportPage.tsx.
 * Drops any customer email addresses, sender lists, subjects, bodies, emailIds, or unknown fields.
 */
function sanitizeSharedReportData(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const out = {};

    if (raw.currentTotal !== undefined) out.currentTotal = safeFiniteNumber(raw.currentTotal);
    if (raw.previousTotal !== undefined) out.previousTotal = safeFiniteNumber(raw.previousTotal);
    if (typeof raw.changeRate === 'string') out.changeRate = raw.changeRate;

    if (raw.kpi && typeof raw.kpi === 'object') {
        out.kpi = {
            totalEmails: safeFiniteNumber(raw.kpi.totalEmails),
            change: typeof raw.kpi.change === 'string' ? raw.kpi.change : String(raw.kpi.change ?? ''),
            avgDaily: safeFiniteNumber(raw.kpi.avgDaily),
            peakDay: typeof raw.kpi.peakDay === 'string' ? raw.kpi.peakDay : '',
        };
    }

    if (Array.isArray(raw.dailyTrend)) {
        out.dailyTrend = raw.dailyTrend
            .filter(item => item && typeof item === 'object')
            .map(item => ({
                date: typeof item.date === 'string' ? item.date : '',
                count: safeFiniteNumber(item.count),
            }));
    }

    if (raw.overallDedupe && typeof raw.overallDedupe === 'object') {
        out.overallDedupe = sanitizeOverallDedupeAllowlist(raw.overallDedupe);
    } else if (raw.overallDedupe === null) {
        out.overallDedupe = null;
    }

    if (Array.isArray(raw.categoryStats)) {
        out.categoryStats = raw.categoryStats
            .filter(cat => cat && typeof cat === 'object')
            .map(cat => {
                const entry = {
                    category: typeof cat.category === 'string' ? cat.category : '',
                    displayName: typeof cat.displayName === 'string' ? cat.displayName : '',
                    current: safeFiniteNumber(cat.current),
                    previous: safeFiniteNumber(cat.previous),
                };
                if (typeof cat.change === 'string') entry.change = cat.change;
                if (typeof cat.changeRate === 'string') entry.changeRate = cat.changeRate;
                const dedupe = sanitizeDedupeStatsAllowlist(cat.dedupeStats);
                if (dedupe) entry.dedupeStats = dedupe;
                const retention = sanitizeRetentionStatsAllowlist(cat.retentionStats);
                if (retention) entry.retentionStats = retention;
                return entry;
            });
    }

    return out;
}

function sanitizeSharedSnapshotMeta(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const baseline = raw.baseline && typeof raw.baseline === 'object' ? raw.baseline : null;
    return {
        generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
        baseline: {
            currentTotal: safeOptionalFiniteNumber(baseline?.currentTotal),
            previousTotal: safeOptionalFiniteNumber(baseline?.previousTotal),
        },
    };
}

module.exports = {
    SHARE_TOKEN_LENGTH,
    DEFAULT_SHARE_EXPIRY_DAYS,
    generateSecureShareToken,
    parseShareExpiryDays,
    buildShareState,
    sanitizeSharedAnalysisText,
    sanitizeSharedReportData,
    sanitizeSharedSnapshotMeta,
};
