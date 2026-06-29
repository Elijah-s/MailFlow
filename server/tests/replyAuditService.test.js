const test = require('node:test');
const assert = require('node:assert/strict');

const { SENT_FOLDERS, isSentFolder } = require('../utils/sentFolders');
const {
    _internal: {
        MAX_PAGE_SIZE,
        normalizeFilters,
        buildFilteredAuditSql,
        mapMessageRow,
    },
} = require('../services/replyAuditService');

test('isSentFolder recognizes first-version sent folder family', () => {
    for (const folder of SENT_FOLDERS) {
        assert.equal(isSentFolder(folder), true, folder);
        assert.equal(isSentFolder(` ${folder} `), true, folder);
    }

    assert.equal(isSentFolder('INBOX'), false);
    assert.equal(isSentFolder('Trash'), false);
});

test('reply audit filters default to seven-day range and enforce page size cap', () => {
    const now = new Date('2026-06-09T12:00:00.000Z');
    const filters = normalizeFilters({}, { now });

    assert.equal(filters.page, 1);
    assert.equal(filters.pageSize, 50);
    assert.equal(filters.dateFrom.toISOString(), '2026-06-02T12:00:00.000Z');
    assert.equal(filters.dateTo, null);

    assert.throws(
        () => normalizeFilters({ pageSize: String(MAX_PAGE_SIZE + 1) }, { now }),
        /pageSize must be <=/
    );
});

test('reply audit dateTo date-only value is treated as inclusive end of day', () => {
    const filters = normalizeFilters({
        dateFrom: '2026-06-01',
        dateTo: '2026-06-09',
    }, { now: new Date('2026-06-09T12:00:00.000Z') });

    assert.equal(filters.dateTo.getHours(), 23);
    assert.equal(filters.dateTo.getMinutes(), 59);
    assert.equal(filters.dateTo.getSeconds(), 59);
    assert.equal(filters.dateTo.getMilliseconds(), 999);
});

test('reply audit filters reject invalid source, message type, dates and pagination', () => {
    assert.throws(() => normalizeFilters({ source: 'client' }), /source is invalid/);
    assert.throws(() => normalizeFilters({ messageType: 'external_client' }), /messageType is invalid/);
    assert.throws(() => normalizeFilters({ dateFrom: 'bad-date' }), /dateFrom is invalid/);
    assert.throws(() => normalizeFilters({ page: '0' }), /page must be a positive integer/);
    assert.throws(
        () => normalizeFilters({ dateFrom: '2026-06-10', dateTo: '2026-06-09' }),
        /dateFrom must be before dateTo/
    );
});

test('reply audit SQL includes sent folder candidates instead of outgoing-only scope', () => {
    const sql = buildFilteredAuditSql();
    assert.match(sql, /e\."direction" = 'outgoing' OR e\."folder" IN \(:sentFolders\)/);
});

test('reply audit SQL classifies legacy sent records by observable evidence', () => {
    const sql = buildFilteredAuditSql();

    assert.match(sql, /lower\(trim\(e\."from"\)\) = 'system' THEN 'system'/);
    assert.match(sql, /LIKE 'fwd:%'.*THEN 'forward'/s);
    assert.match(sql, /LIKE 're:%' THEN 'reply'/);
    assert.match(sql, /THEN 'direct_send'/);
});

test('reply audit summary does not cap user ranking to top ten', () => {
    const sql = require('../services/replyAuditService').getReplyAuditSummary.toString();
    const userRankingSql = sql.slice(
        sql.indexOf('COALESCE("senderUserId"::text'),
        sql.indexOf(') AS "userRanking"')
    );

    assert.doesNotMatch(userRankingSql, /LIMIT 10/);
});

test('reply audit message mapper preserves target fields and unknown sender', () => {
    const row = {
        id: 10,
        sentAt: null,
        effectiveSentAt: new Date('2026-06-09T10:00:00.000Z'),
        senderUser: null,
        source: 'unknown',
        messageType: 'unknown',
        accountCode: null,
        subject: 'Subject',
        to: 'user@example.com',
        originalEmailId: null,
        replyToSubject: null,
        detailTargetEmailId: 10,
        detailTargetAccountId: 2,
    };

    assert.deepEqual(mapMessageRow(row), {
        id: 10,
        sentAt: null,
        effectiveSentAt: '2026-06-09T10:00:00.000Z',
        senderUser: null,
        source: 'unknown',
        messageType: 'unknown',
        accountCode: '未知业务线',
        subject: 'Subject',
        to: 'user@example.com',
        replyToEmailId: null,
        replyToSubject: null,
        detailTargetEmailId: 10,
        detailTargetAccountId: 2,
    });
});
