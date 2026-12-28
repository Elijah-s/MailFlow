const test = require('node:test');
const assert = require('node:assert/strict');
const stats = require('../services/botNotification/senderStatistics');
const templates = require('../services/botNotification/messageTemplate');

function events(senders) {
    return senders.map((from, i) => ({ id: String(i + 1), emailId: i + 1, accountId: 1,
        occurredAt: new Date('2026-09-08T01:10:00Z'), email: { id: i + 1, accountId: 1, from } }));
}
function context(snapshot) {
    return { businessLine: 'TEST', count: snapshot.emailCount, senderStats: snapshot,
        windowStart: new Date('2026-09-08T01:00:00Z'), windowEnd: new Date('2026-09-08T02:00:00Z') };
}
function resultFor(snapshot) {
    return { sourceEmailCount: snapshot.emailCount, dominantIssue: 'Login', clusters: [
        { clusterLabel: 'Login', count: snapshot.emailCount, opaqueIds: snapshot.members.map(row => row.opaqueId) },
    ] };
}
function membership(snapshot) { return snapshot.members.map(({ emailId, opaqueId }) => ({ emailId, opaqueId })); }

test('sender normalization uses stored mailbox, preserves aliases/local case, and rejects unidentified values', () => {
    assert.equal(stats.normalizeSender('Display Name <Case@EXAMPLE.COM>'), 'Case@example.com');
    assert.equal(stats.normalizeSender('Case+tag@example.com'), 'Case+tag@example.com');
    assert.notEqual(stats.normalizeSender('case@example.com'), stats.normalizeSender('Case@example.com'));
    assert.equal(stats.normalizeSender('name@例子.测试'), 'name@xn--fsqu00a.xn--0zwm56d');
    for (const value of ['', null, 'unknown', 'a@b.test,b@b.test', 'a@example.test b@example.test',
        'a@example.test; b@example.test', 'a@b.test\nX: test', 'name only', 'Name <a@example.test> trailing']) assert.equal(stats.normalizeSender(value), null);
});

test('same frozen cohort yields exact repeat-user metrics without storing mailboxes', () => {
    const sizes = [5, 5, 5, 4, 4, 1, 1, 1, 1, 1, 1, 1];
    const rows = events(sizes.flatMap((n, i) => Array(n).fill(`customer-${i}@example.invalid`)));
    const snapshot = stats.buildSenderSnapshot(rows.reverse());
    assert.deepEqual([snapshot.emailCount, snapshot.userCount, snapshot.repeatUserCount,
        snapshot.repeatUserEmailCount, snapshot.additionalEmailCount, snapshot.unknownSenderEmailCount], [30, 12, 5, 23, 18, 0]);
    assert.equal(stats.validateSenderSnapshot(snapshot, 30), snapshot);
    assert.doesNotMatch(JSON.stringify(snapshot), /@|customer|example/);
    rows[0].email.from = 'changed@example.invalid';
    assert.equal(stats.validateSenderSnapshot(snapshot, 30).userCount, 12);
    const rendered = templates.renderMessageTemplate({ kind: 'base', template: '{{businessLine}} {{count}} {{userSummary}}', context: context(snapshot) });
    assert.match(rendered, /12位用户.*5位多次发信.*23封.*18封/);
});

test('unknown senders are not merged and coverage disclosure cannot vanish from custom templates', () => {
    const snapshot = stats.buildSenderSnapshot(events(['a@example.invalid', 'unknown', '']));
    assert.equal(snapshot.userCount, 1);
    assert.equal(snapshot.unknownSenderEmailCount, 2);
    const rendered = templates.renderMessageTemplate({ kind: 'base', template: '{{businessLine}} {{count}} {{userCount}} {{userCount}}', context: context(snapshot) });
    assert.equal(rendered.split('发件邮箱识别覆盖').length, 2);
    assert.match(rendered, /1\/3封，2封未识别/);
    const summaries = templates.renderMessageTemplate({ kind: 'base', template: '{{businessLine}} {{count}} {{userSummary}} {{userSummary}}', context: context(snapshot) });
    assert.equal(summaries.split('发件邮箱识别覆盖').length, 2);
    const none = stats.buildSenderSnapshot(events(['unknown', '']));
    assert.deepEqual([none.userCount, none.repeatUserCount, none.additionalEmailCount], [0, 0, 0]);
});

test('snapshot refuses duplicate/missing/cross-account membership and count/checksum tampering', () => {
    const rows = events(['a@example.invalid', 'a@example.invalid']);
    assert.throws(() => stats.buildSenderSnapshot([rows[0], rows[0]]), /STATISTICS_INVALID/);
    assert.throws(() => stats.buildSenderSnapshot([{ ...rows[0], email: null }]), /STATISTICS_INVALID/);
    assert.throws(() => stats.buildSenderSnapshot([{ ...rows[0], accountId: 2 }]), /STATISTICS_INVALID/);
    const snapshot = stats.buildSenderSnapshot(rows);
    assert.throws(() => stats.validateSenderSnapshot({ ...snapshot, userCount: 0 }, 2), /STATISTICS_INVALID/);
    assert.throws(() => stats.validateSenderSnapshot(snapshot, 3), /STATISTICS_INVALID/);
});

test('explicit size-limit and legacy states never become zero counts or break old templates', () => {
    const limited = stats.buildSenderSnapshot(events(['a@example.invalid']), { maxBytes: 1 });
    assert.equal(limited.status, 'unavailable');
    assert.equal(limited.members, undefined);
    assert.match(templates.renderMessageTemplate({ kind: 'base', template: '{{businessLine}} {{count}} {{userCount}}', context: context(limited) }), /暂不可用/);
    const legacy = { ...context(limited), senderStats: null };
    assert.match(templates.renderMessageTemplate({ kind: 'base', template: '{{businessLine}} {{count}} {{userCount}}', context: legacy }), /未记录/);
    assert.equal(templates.renderMessageTemplate({ kind: 'base', template: '{{businessLine}} {{count}}', context: { ...legacy, senderStats: { invalid: true } } }), 'TEST 1');
});

test('issue/user projection preserves mail partitions and unions users across categories', () => {
    const snapshot = stats.buildSenderSnapshot(events(['a@example.invalid', 'a@example.invalid', 'b@example.invalid', 'unknown']));
    const result = { sourceEmailCount: 4, dominantIssue: 'Login', clusters: [
        { clusterLabel: 'Login', count: 2, opaqueIds: ['m0001', 'm0003'] },
        { clusterLabel: 'Other', count: 2, opaqueIds: ['m0002', 'm0004'] },
    ] };
    const projection = stats.buildIssueStatistics(result, snapshot, membership(snapshot));
    assert.deepEqual(projection.issues.map(row => row.userCount), [2, 1]);
    assert.equal(snapshot.userCount, 2);
    assert.equal(projection.issues[1].unknownSenderEmailCount, 1);
    assert.deepEqual(projection.totals, { emailCount: 4, knownEmailCount: 3, unknownSenderEmailCount: 1,
        userCount: 2, repeatUserCount: 1, repeatUserEmailCount: 2, additionalEmailCount: 1 });
    assert.throws(() => stats.buildIssueStatistics(result, snapshot, membership(snapshot).reverse()), /STATISTICS_INVALID/);
    assert.throws(() => stats.buildIssueStatistics({ ...result, clusters: [result.clusters[0]] }, snapshot, membership(snapshot)), /STATISTICS_INVALID/);
});

test('actual final category merging unions Other users and includes unreadable mail in coverage', () => {
    const snapshot = stats.buildSenderSnapshot(events(['a@x.test', 'b@x.test', 'c@x.test', 'd@x.test', 'e@x.test', 'same@x.test', 'same@x.test', 'unknown']));
    const inputs = snapshot.members.map((row, i) => ({ opaqueId: row.opaqueId, subject: i === 7 ? '' : 'Login issue', body: i === 7 ? '' : 'Please help' }));
    const units = [['A', [0, 1]], ['B', [2, 3]], ['C', [4]], ['D', [5]], ['E', [6]]].map(([clusterLabel, indices]) => ({
        clusterLabel, explanation: 'Issue', opaqueIds: indices.map(i => snapshot.members[i].opaqueId),
    }));
    const { result } = require('../services/botNotification/analysisService').finalizeAnalysisResult({ inputs,
        mapResults: snapshot.members.slice(0, 7).map(row => ({ opaqueId: row.opaqueId, confidence: 0.9 })), finalUnits: units,
        businessLine: 'TEST', windowStart: new Date('2026-09-08T01:00:00Z'), windowEnd: new Date('2026-09-08T02:00:00Z') });
    const projection = stats.buildIssueStatistics(result, snapshot, membership(snapshot));
    assert.equal(projection.issues.find(row => row.clusterLabel === '其他').userCount, 1);
    assert.equal(projection.issues.find(row => row.clusterLabel === '其他').emailCount, 2);
    assert.equal(projection.issues.find(row => row.clusterLabel === '未分类').unknownSenderEmailCount, 1);
});

test('bounded sender lists disclose exact top-five/top-three remainder counts', () => {
    const snapshot = stats.buildSenderSnapshot(events(Array.from({ length: 7 }, (_, i) => [`u${i}@x.test`, `u${i}@x.test`]).flat()));
    const result = resultFor(snapshot);
    result.userStatistics = stats.buildIssueStatistics(result, snapshot, membership(snapshot));
    const { values } = stats.formatStatistics({ snapshot, result, count: 14, kind: 'analysis', variables: ['repeatUserBreakdown', 'issueUserDetails'] });
    assert.match(values.repeatUserBreakdown, /其余2位用户4封$/);
    assert.match(values.issueUserDetails, /其余4位用户8封$/);
});

test('enrichment failure retains completed AI result and is explicitly unavailable', () => {
    const snapshot = stats.buildSenderSnapshot(events(['a@example.invalid']));
    const result = resultFor(snapshot);
    const original = JSON.stringify(result);
    const enriched = stats.enrichAnalysisResult(result, snapshot, []);
    assert.equal(enriched.userStatistics.reason, 'integrity_error');
    assert.equal(JSON.stringify(result), original);
    assert.equal(stats.enrichAnalysisResult(result, null, []), result);
});

test('invalid stored snapshot or issue projection renders explicit unavailable values without blocking notification', () => {
    const good = stats.buildSenderSnapshot(events(['a@example.invalid', 'a@example.invalid']));
    const result = { ...resultFor(good), analysisConclusion: '全部同类', dominantCount: 2, dominantShare: '100%',
        issueBreakdown: 'Login 2', analysisCoverage: '2/2' };
    result.userStatistics = stats.buildIssueStatistics(result, good, membership(good));
    const renderer = require('../services/botNotification/deliveryRenderer');
    const batch = { businessLine: 'TEST', eventCount: 2, windowStartedAt: new Date('2026-09-08T01:00:00Z'),
        windowClosedAt: new Date('2026-09-08T02:00:00Z'), senderStatsJson: { ...good, userCount: 99 } };
    let ctx = renderer.buildContext({ batch, resultJson: result });
    const template = templates.DEFAULT_ANALYSIS_MESSAGE_TEMPLATE + '\n{{userSummary}}/{{issueUserDetails}}';
    assert.match(templates.renderMessageTemplate({ kind: 'analysis', template, context: ctx }), /用户统计暂不可用/);
    const badProjection = { ...result, userStatistics: { ...result.userStatistics, totals: { userCount: 99 } } };
    ctx = renderer.buildContext({ batch: { ...batch, senderStatsJson: good }, resultJson: badProjection });
    assert.match(templates.renderMessageTemplate({ kind: 'analysis', template, context: ctx }), /问题用户统计暂不可用/);
});

test('new optional base/AI variables share consistent preview/test fixtures and distribution alternatives', () => {
    const base = '{{businessLine}} {{count}} {{userCount}} {{repeatUserEmailCount}} {{additionalEmailCount}}';
    assert.match(templates.renderPreviewMessage('base', base).text, /17 7 14 10/);
    assert.match(templates.renderTestMessage('base', base), /17 7 14 10/);
    const analysis = templates.DEFAULT_ANALYSIS_MESSAGE_TEMPLATE.replace('{{issueBreakdown}}', '{{issueUserBreakdown}}') + '\n{{userCount}} {{dominantUserCount}} {{issueUserDetails}}';
    assert.doesNotThrow(() => templates.validateMessageTemplate('analysis', analysis));
    assert.match(templates.renderPreviewMessage('analysis', analysis).text, /14封\/已识别4位用户/);
    assert.throws(() => templates.validateMessageTemplate('analysis', analysis.replace('{{issueUserBreakdown}}', '')), /REQUIRED_VARIABLE/);
    assert.throws(() => templates.validateMessageTemplate('base', base + '{{issueUserBreakdown}}'), /UNKNOWN_VARIABLE/);
    assert.doesNotMatch(templates.renderPreviewMessage('analysis', analysis).text, /@|undefined|NaN/);
});

test('real ingestion selects primary stored From and snapshot reports stored-field coverage', async () => {
    const imapSync = require('../services/imapSync');
    const senders = [];
    for (const header of ['From: a@example.test, b@example.test\r\n', 'From: a@example.test\r\n', '']) {
        const payload = await imapSync.parseRawEmailPayload({ raw: `${header}To: support@example.test\r\nSubject: Test\r\n\r\nFixture`,
            account: { id: 1, email: 'support@example.test' }, folder: 'INBOX', imapUid: 1, identity: null });
        senders.push(payload.from);
    }
    assert.deepEqual(senders, ['a@example.test', 'a@example.test', 'unknown']);
    const s = stats.buildSenderSnapshot(events(senders));
    assert.deepEqual([s.emailCount, s.knownEmailCount, s.unknownSenderEmailCount, s.userCount, s.repeatUserCount, s.repeatUserEmailCount, s.additionalEmailCount], [3, 2, 1, 1, 1, 2, 1]);
});
