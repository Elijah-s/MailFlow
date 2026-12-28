const test = require('node:test');
const assert = require('node:assert/strict');

const conversationStats = require('../services/conversationStats');
const { EmailCategory, sequelize } = require('../models');

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

test('conversation overview SQL scopes incoming and reply rows to operational accounts', async (t) => {
    let capturedSql = '';
    let capturedReplacements = null;

    mockMethod(t, sequelize, 'query', async (sql, options) => {
        capturedSql = sql;
        capturedReplacements = options.replacements;
        return [{
            incomingEmails: 0,
            uniqueUsers: 0,
            sessions: 0,
            handledSessions: 0,
            completedSessions: 0,
            uncompletedSessions: 0,
            replyCompletedSessions: 0,
            closeCompletedSessions: 0,
            sessionsTrend: [],
            completedTrend: [],
            categoryAll: [],
            categoryCompleted: [],
            categoryUncompleted: [],
        }];
    });
    mockMethod(t, EmailCategory, 'findAll', async () => []);

    await conversationStats.getConversationOverviewStats({
        accountId: 7,
        periodStart: new Date('2026-07-01T00:00:00.000Z'),
        periodEnd: new Date('2026-07-31T23:59:59.000Z'),
        asOf: new Date('2026-07-31T23:59:59.000Z'),
    });

    const operationalScopeMatches = capturedSql.match(/ma\."removedAt" IS NULL/g) || [];
    assert.equal(operationalScopeMatches.length, 2);
    assert.match(capturedSql, /FROM "MailAccounts" ma/);
    assert.match(capturedSql, /date_trunc\('day', session_start AT TIME ZONE 'Asia\/Shanghai'\)/);
    assert.equal(capturedReplacements.accountId, 7);
});

test('resolvePeriodRange parses YYYY-MM-DD bounds in UTC+8 (Asia/Shanghai)', () => {
    const { periodStart, periodEnd } = conversationStats.resolvePeriodRange({
        startDate: '2026-11-01',
        endDate: '2026-11-30',
    });

    assert.equal(periodStart.toISOString(), new Date('2026-11-01T00:00:00+08:00').toISOString());
    assert.equal(periodEnd.toISOString(), new Date('2026-11-30T23:59:59+08:00').toISOString());
});

test('incomplete conversation SQL scopes sessions to operational accounts', async (t) => {
    let capturedSql = '';

    mockMethod(t, sequelize, 'query', async (sql) => {
        capturedSql = sql;
        return [];
    });

    await conversationStats.getIncompleteConversationSessions({
        periodStart: new Date('2026-07-01T00:00:00.000Z'),
        periodEnd: new Date('2026-07-31T23:59:59.000Z'),
        asOf: new Date('2026-07-31T23:59:59.000Z'),
    });

    assert.match(capturedSql, /ma\."removedAt" IS NULL/);
});
