'use strict';

const crypto = require('node:crypto');
const { domainToASCII } = require('node:url');
const { isDeepStrictEqual } = require('node:util');
const addressParser = require('nodemailer/lib/addressparser');
const { Validator } = require('sequelize');
const { assignOpaqueIds } = require('./batchEmailOrder');

const VERSION = 'stored-from-mailbox-v1';
const ISSUE_VERSION = 'issue-users-v1';
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const SOURCE = 'Email.from';
const COMMON_KEYS = ['userCount', 'repeatUserCount', 'repeatUserEmailCount', 'additionalEmailCount',
    'unknownSenderEmailCount', 'userCoverage', 'userSummary', 'repeatUserBreakdown'];
const ISSUE_KEYS = ['dominantUserCount', 'issueUserBreakdown', 'issueUserDetails'];

function invalid() {
    throw Object.assign(new Error('BOT_NOTIFICATION_SENDER_STATISTICS_INVALID'), { code: 'BOT_NOTIFICATION_SENDER_STATISTICS_INVALID' });
}

function normalizeSender(value) {
    if (typeof value !== 'string' || value.length > 8192 || /[\r\n\0]/.test(value)) return null;
    const addresses = addressParser(value, { flatten: true });
    if (addresses.length !== 1 || !addresses[0].address) return null;
    const address = addresses[0].address;
    // The tolerant RFC parser may turn a second bare address into a display name.
    // Accept only a complete bare mailbox or one explicitly delimited name-addr.
    const raw = value.trim();
    if (raw !== address) {
        const opening = raw.lastIndexOf('<');
        const closing = raw.lastIndexOf('>');
        if (opening < 0 || closing !== raw.length - 1 || raw.slice(opening + 1, closing).trim() !== address
            || /[<>]/.test(raw.slice(0, opening))) return null;
    }
    const at = address.lastIndexOf('@');
    if (at <= 0) return null;
    const domain = domainToASCII(address.slice(at + 1)).toLowerCase();
    const canonical = `${address.slice(0, at)}@${domain}`;
    return domain && Validator.isEmail(canonical, { require_tld: false }) ? canonical : null;
}

function metrics(members) {
    const counts = new Map();
    for (const member of members) {
        if (member.senderRef != null) counts.set(member.senderRef, (counts.get(member.senderRef) || 0) + 1);
    }
    const senders = [...counts].map(([senderRef, emailCount]) => ({ senderRef, emailCount }))
        .sort((a, b) => b.emailCount - a.emailCount || a.senderRef.localeCompare(b.senderRef));
    const knownEmailCount = senders.reduce((sum, row) => sum + row.emailCount, 0);
    const repeated = senders.filter(row => row.emailCount >= 2);
    return {
        emailCount: members.length,
        knownEmailCount,
        unknownSenderEmailCount: members.length - knownEmailCount,
        userCount: senders.length,
        repeatUserCount: repeated.length,
        repeatUserEmailCount: repeated.reduce((sum, row) => sum + row.emailCount, 0),
        additionalEmailCount: knownEmailCount - senders.length,
        senders,
    };
}

function withChecksum(value) {
    return { ...value, checksum: crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex') };
}

function snapshotFromMembers(members) {
    members = members.map(({ emailId, opaqueId, senderRef }) => ({ emailId, opaqueId, senderRef }));
    const totals = metrics(members);
    return withChecksum({ version: VERSION, source: SOURCE,
        status: totals.unknownSenderEmailCount ? 'partial' : 'complete', ...totals, members });
}

function unavailableSnapshot(emailCount) {
    return withChecksum({ version: VERSION, source: SOURCE, status: 'unavailable', reason: 'size_limit', emailCount });
}

function buildSenderSnapshot(events, { maxBytes = MAX_SNAPSHOT_BYTES } = {}) {
    const ids = new Set();
    const records = events.map(row => {
        const event = row.get ? row.get({ plain: true }) : row;
        const email = event.email;
        if (!Number.isSafeInteger(event.emailId) || event.emailId <= 0 || ids.has(event.emailId)
            || !email || email.id !== event.emailId || email.accountId !== event.accountId
            || !Number.isFinite(new Date(event.occurredAt).getTime())) invalid();
        ids.add(event.emailId);
        return { emailId: event.emailId, eventId: String(event.id), occurredAt: new Date(event.occurredAt).getTime(), from: email.from };
    });
    const senderRefs = new Map();
    const members = assignOpaqueIds(records).map(record => {
        const sender = normalizeSender(record.from);
        if (sender && !senderRefs.has(sender)) senderRefs.set(sender, `U${String(senderRefs.size + 1).padStart(3, '0')}`);
        return { emailId: record.emailId, opaqueId: record.opaqueId, senderRef: sender ? senderRefs.get(sender) : null };
    });
    const snapshot = snapshotFromMembers(members);
    return Buffer.byteLength(JSON.stringify(snapshot)) > maxBytes ? unavailableSnapshot(members.length) : snapshot;
}

function validateSenderSnapshot(snapshot, emailCount) {
    if (snapshot == null) return null;
    if (!Number.isSafeInteger(emailCount) || emailCount < 1 || snapshot.emailCount !== emailCount) invalid();
    if (snapshot.status === 'unavailable') {
        if (!isDeepStrictEqual(snapshot, unavailableSnapshot(emailCount))) invalid();
        return snapshot;
    }
    if (!Array.isArray(snapshot.members) || snapshot.members.length !== emailCount) invalid();
    const emails = new Set();
    const refs = new Set();
    for (const [index, member] of snapshot.members.entries()) {
        if (!member || Object.keys(member).sort().join(',') !== 'emailId,opaqueId,senderRef'
            || !Number.isSafeInteger(member.emailId) || member.emailId <= 0 || emails.has(member.emailId)
            || member.opaqueId !== `m${String(index + 1).padStart(4, '0')}`
            || (member.senderRef !== null && !/^U\d{3,}$/.test(member.senderRef))) invalid();
        emails.add(member.emailId);
        if (member.senderRef != null && !refs.has(member.senderRef)) {
            if (member.senderRef !== `U${String(refs.size + 1).padStart(3, '0')}`) invalid();
            refs.add(member.senderRef);
        }
    }
    if (!isDeepStrictEqual(snapshot, snapshotFromMembers(snapshot.members))) invalid();
    return snapshot;
}

function unavailableIssues(reason) {
    return { version: ISSUE_VERSION, status: 'unavailable', reason };
}

function buildIssueStatistics(result, snapshot, membership) {
    const source = validateSenderSnapshot(snapshot, result.sourceEmailCount);
    if (!source) return unavailableIssues('legacy_unavailable');
    if (source.status === 'unavailable') return unavailableIssues(source.reason);
    const expected = source.members.map(({ emailId, opaqueId }) => ({ emailId, opaqueId }));
    if (!isDeepStrictEqual(membership, expected)) invalid();
    if (!Array.isArray(result.clusters)) invalid();
    const byId = new Map(source.members.map(member => [member.opaqueId, member]));
    const assigned = new Set();
    const issues = result.clusters.map(cluster => {
        if (!Array.isArray(cluster.opaqueIds) || cluster.count !== cluster.opaqueIds.length || typeof cluster.clusterLabel !== 'string') invalid();
        const members = cluster.opaqueIds.map(id => {
            if (!byId.has(id) || assigned.has(id)) invalid();
            assigned.add(id);
            return byId.get(id);
        });
        return { clusterLabel: cluster.clusterLabel, ...metrics(members) };
    });
    if (assigned.size !== result.sourceEmailCount) invalid();
    const totals = Object.fromEntries(['emailCount', 'knownEmailCount', 'unknownSenderEmailCount',
        'userCount', 'repeatUserCount', 'repeatUserEmailCount', 'additionalEmailCount'].map(key => [key, source[key]]));
    return { version: ISSUE_VERSION, status: source.status, snapshotHash: source.checksum, totals, issues };
}

function enrichAnalysisResult(result, snapshot, membership) {
    if (snapshot == null) return result;
    try {
        return { ...result, userStatistics: buildIssueStatistics(result, snapshot, membership) };
    } catch (error) {
        console.error('[BotNotificationUserStatistics] enrichment failed:', error.code || 'BOT_NOTIFICATION_SENDER_STATISTICS_INVALID');
        return { ...result, userStatistics: unavailableIssues('integrity_error') };
    }
}

function senderBreakdown(senders, limit) {
    if (!senders.length) return '无';
    const selected = senders.slice(0, limit);
    const text = selected.map(row => `${row.senderRef} ${row.emailCount}封`).join('；');
    const remainder = senders.slice(limit);
    return remainder.length ? `${text}；其余${remainder.length}位用户${remainder.reduce((sum, row) => sum + row.emailCount, 0)}封` : text;
}

function formatStatistics({ snapshot, result, count, kind, variables }) {
    const selected = [...COMMON_KEYS, ...ISSUE_KEYS].filter(key => variables.includes(key));
    if (!selected.length) return { values: {}, coverage: '' };
    let source;
    try { source = validateSenderSnapshot(snapshot, count); }
    catch (error) {
        console.error('[BotNotificationUserStatistics] render snapshot invalid:', error.code || 'BOT_NOTIFICATION_SENDER_STATISTICS_INVALID');
        return { values: Object.fromEntries(selected.map(key => [key, '用户统计暂不可用'])), coverage: '' };
    }
    const missing = source == null ? '本批次未记录用户统计' : '用户统计暂不可用';
    if (!source || source.status === 'unavailable') return { values: Object.fromEntries(selected.map(key => [key, missing])), coverage: '' };
    const values = Object.fromEntries(COMMON_KEYS.slice(0, 5).map(key => [key, String(source[key])]));
    const coverage = `发件邮箱识别覆盖：${source.knownEmailCount}/${count}封，${source.unknownSenderEmailCount}封未识别`;
    values.userCoverage = `${source.knownEmailCount}/${count}`;
    values.userSummary = `已识别${source.userCount}位用户（按系统保存的发件邮箱），${source.repeatUserCount}位多次发信，共${source.repeatUserEmailCount}封，首封之外${source.additionalEmailCount}封`;
    values.repeatUserBreakdown = senderBreakdown(source.senders.filter(row => row.emailCount >= 2), 5);
    if (kind === 'analysis' && selected.some(key => ISSUE_KEYS.includes(key))) {
        const projected = result?.userStatistics;
        if (!projected || projected.status === 'unavailable') {
            for (const key of ISSUE_KEYS) values[key] = '问题用户统计暂不可用';
        } else {
            try {
                const expected = buildIssueStatistics(result, source, source.members.map(({ emailId, opaqueId }) => ({ emailId, opaqueId })));
                if (!isDeepStrictEqual(expected, projected)) invalid();
            } catch (error) {
                console.error('[BotNotificationUserStatistics] render projection invalid:', error.code || 'BOT_NOTIFICATION_SENDER_STATISTICS_INVALID');
                for (const key of ISSUE_KEYS) values[key] = '问题用户统计暂不可用';
                return { values, coverage: source.status === 'partial' ? coverage : '' };
            }
            values.dominantUserCount = String(projected.issues.find(issue => issue.clusterLabel === result.dominantIssue)?.userCount || 0);
            values.issueUserBreakdown = projected.issues.map(issue => `${issue.clusterLabel} ${issue.emailCount}封/已识别${issue.userCount}位用户${issue.unknownSenderEmailCount ? `/${issue.unknownSenderEmailCount}封未识别` : ''}`).join('；');
            values.issueUserDetails = projected.issues.map(issue => `${issue.clusterLabel}：${senderBreakdown(issue.senders, 3)}`).join('\n');
        }
    }
    const covered = variables.includes('userCoverage') && variables.includes('unknownSenderEmailCount');
    return { values, coverage: source.status === 'partial' && !covered ? coverage : '' };
}

module.exports = { VERSION, MAX_SNAPSHOT_BYTES, COMMON_KEYS, ISSUE_KEYS, normalizeSender,
    buildSenderSnapshot, validateSenderSnapshot, buildIssueStatistics, enrichAnalysisResult, formatStatistics };
