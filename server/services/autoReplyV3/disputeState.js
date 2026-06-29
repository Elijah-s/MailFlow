const DEFAULT_DISPUTE_WAIT_MS = 120000;

function normalizeSenderEmail(value) {
    const text = String(value || '').trim().toLowerCase();
    if (!text) return null;

    const match = text.match(/<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>/);
    if (match) return match[1];

    const direct = text.match(/([^<>\s,;]+@[^<>\s,;]+\.[^<>\s,;]+)/);
    return direct ? direct[1] : null;
}

function parseDateMs(value) {
    if (!value) return null;
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : null;
}

function getEmailReferenceTimeMs(email = {}) {
    return parseDateMs(email.receivedAt)
        || parseDateMs(email.date)
        || parseDateMs(email.createdAt)
        || null;
}

function sortLogsByNewest(logs = []) {
    return [...logs].sort((left, right) => {
        const rightTime = parseDateMs(right?.queriedAt) || 0;
        const leftTime = parseDateMs(left?.queriedAt) || 0;
        if (rightTime !== leftTime) return rightTime - leftTime;
        return (Number(right?.id) || 0) - (Number(left?.id) || 0);
    });
}

function deriveDisputeState(logs = [], options = {}) {
    const latest = sortLogsByNewest(Array.isArray(logs) ? logs : [logs]).filter(Boolean)[0] || null;
    if (latest) {
        if (latest.error) {
            return {
                status: 'error',
                latestLog: latest,
                reasonCodes: ['dispute_query_error'],
            };
        }

        if (latest.hasDispute === true) {
            return {
                status: 'has_dispute',
                latestLog: latest,
                reasonCodes: ['dispute_query_has_dispute'],
            };
        }

        if (latest.hasDispute === false) {
            return {
                status: 'no_dispute',
                latestLog: latest,
                reasonCodes: ['dispute_query_no_dispute'],
            };
        }

        return {
            status: 'error',
            latestLog: latest,
            reasonCodes: ['dispute_query_malformed_log'],
        };
    }

    const waitMs = Number.isFinite(Number(options.waitMs))
        ? Number(options.waitMs)
        : DEFAULT_DISPUTE_WAIT_MS;
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const emailTimeMs = getEmailReferenceTimeMs(options.email || {});

    if (!emailTimeMs || nowMs - emailTimeMs <= waitMs) {
        return {
            status: 'pending',
            latestLog: null,
            reasonCodes: ['dispute_query_pending'],
        };
    }

    return {
        status: 'missing',
        latestLog: null,
        reasonCodes: ['dispute_query_missing'],
    };
}

async function loadDisputeStateForEmail(email = {}, deps = {}) {
    const currentEmailLogs = typeof deps.loadDisputeLogsForEmail === 'function'
        ? await deps.loadDisputeLogsForEmail(email)
        : await loadDisputeLogsFromModel(email, deps);

    return deriveDisputeState(currentEmailLogs, {
        email,
        waitMs: deps.waitMs,
        nowMs: deps.nowMs,
    });
}

async function loadDisputeLogsFromModel(email = {}, deps = {}) {
    if (!email.id) return [];

    const models = deps.models || require('../../models');
    const DisputeQueryLog = deps.DisputeQueryLog || models.DisputeQueryLog;
    if (!DisputeQueryLog || typeof DisputeQueryLog.findAll !== 'function') {
        throw new Error('DisputeQueryLog model is not available');
    }

    return DisputeQueryLog.findAll({
        where: { emailId: email.id },
        order: [
            ['queriedAt', 'DESC'],
            ['id', 'DESC'],
        ],
        limit: 5,
    });
}

module.exports = {
    DEFAULT_DISPUTE_WAIT_MS,
    normalizeSenderEmail,
    deriveDisputeState,
    loadDisputeStateForEmail,
    _internal: {
        getEmailReferenceTimeMs,
        sortLogsByNewest,
    },
};
