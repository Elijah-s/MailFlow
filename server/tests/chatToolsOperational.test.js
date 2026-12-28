const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const { executeTool } = require('../services/chatTools');
const { Email, EmailTicket, sequelize } = require('../models');

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

test('Chat search_inbox uses operational account scope', async (t) => {
    let capturedWhere = null;

    mockMethod(t, Email, 'findAll', async (options) => {
        capturedWhere = options.where;
        return [];
    });

    const result = await executeTool('search_inbox', { query: 'refund' });

    assert.equal(result.count, 0);
    assert.ok(Object.getOwnPropertySymbols(capturedWhere).includes(Op.and));
});

test('Chat get_ticket_list only includes tickets whose email account is operational', async (t) => {
    let capturedInclude = null;

    mockMethod(t, EmailTicket, 'findAll', async (options) => {
        capturedInclude = options.include;
        return [];
    });

    const result = await executeTool('get_ticket_list', { limit: 5 });

    assert.equal(result.count, 0);
    const emailInclude = capturedInclude.find(include => include.as === 'email');
    assert.ok(emailInclude.required);
    assert.ok(Object.getOwnPropertySymbols(emailInclude.where).includes(Op.and));
});

test('Chat get_email_detail returns ACCOUNT_REMOVED for removed-account direct email ids', async (t) => {
    mockMethod(t, Email, 'findByPk', async () => ({
        id: 20,
        subject: 'Hidden',
        from: 'customer@example.com',
        body: 'historical body',
        MailAccount: {
            id: 7,
            removedAt: new Date('2026-07-25T00:00:00.000Z'),
        },
    }));

    const result = await executeTool('get_email_detail', { emailId: 20 });

    assert.equal(result.code, 'ACCOUNT_REMOVED');
});

test('Chat does not declare or execute arbitrary raw database queries', async (t) => {
    let queried = false;
    mockMethod(t, sequelize, 'query', async () => {
        queried = true;
        return [[]];
    });

    const { TOOL_DECLARATIONS } = require('../services/chatTools');
    assert.equal(TOOL_DECLARATIONS.some(tool => tool.name === 'query_database'), false);

    for (const table of [
        'MailAccounts',
        'Emails',
        'EmailTickets',
        'DraftReplies',
        'QualityReviewCases',
        'ExternalApiLogs',
        'DisputeQueryLogs',
        'TranslationJobs',
        'Users',
    ]) {
        const result = await executeTool('query_database', {
            sql: `SELECT * FROM "${table}"`,
        });
        assert.equal(result.code, 'RAW_DATABASE_QUERY_DISABLED');
    }
    assert.equal(queried, false);
});
