const test = require('node:test');
const assert = require('node:assert/strict');

const { Email } = require('../models');
const { getEmailThread } = require('../services/emailThreadService');

function stubEmailQueries({ seed, findAllResults }) {
    const originalFindByPk = Email.findByPk;
    const originalFindAll = Email.findAll;
    const calls = { findByPk: [], findAll: [] };

    Email.findByPk = async (...args) => {
        calls.findByPk.push(args);
        return seed;
    };
    Email.findAll = async (...args) => {
        calls.findAll.push(args);
        return findAllResults[Math.min(calls.findAll.length - 1, findAllResults.length - 1)] || [];
    };

    return {
        calls,
        restore() {
            Email.findByPk = originalFindByPk;
            Email.findAll = originalFindAll;
        },
    };
}

test('getEmailThread keeps default full queries when attributes are not provided', async () => {
    const seed = {
        id: 1,
        accountId: 3,
        replyTo: null,
        messageId: '<seed@example.com>',
        rfcInReplyTo: null,
        rfcReferences: null,
        receivedAt: new Date('2026-07-01T00:00:00.000Z'),
    };
    const stub = stubEmailQueries({ seed, findAllResults: [[seed]] });

    try {
        const result = await getEmailThread(1);

        assert.equal(result.seed, seed);
        assert.equal(stub.calls.findByPk[0][0], 1);
        assert.equal(stub.calls.findByPk[0][1].include[0].where.removedAt, null);
        assert.equal(stub.calls.findByPk[0][1].include[0].required, true);
        assert.equal(Object.hasOwn(stub.calls.findAll[0][0], 'attributes'), false);
        assert.equal(stub.calls.findAll[0][0].include[0].where.removedAt, null);
        assert.equal(stub.calls.findAll[0][0].include[0].required, true);
    } finally {
        stub.restore();
    }
});

test('getEmailThread applies optional attributes to seed and both thread query rounds', async () => {
    const attrs = ['id', 'accountId', 'replyTo', 'messageId', 'rfcInReplyTo', 'rfcReferences', 'receivedAt', 'preview'];
    const seed = {
        id: 1,
        accountId: 3,
        replyTo: null,
        messageId: '<seed@example.com>',
        rfcInReplyTo: null,
        rfcReferences: null,
        receivedAt: new Date('2026-07-01T00:00:00.000Z'),
    };
    const reply = {
        id: 2,
        accountId: 3,
        replyTo: 1,
        messageId: '<reply@example.com>',
        rfcInReplyTo: '<seed@example.com>',
        rfcReferences: '<seed@example.com>',
        receivedAt: new Date('2026-07-01T00:05:00.000Z'),
    };
    const stub = stubEmailQueries({ seed, findAllResults: [[seed, reply], []] });

    try {
        const result = await getEmailThread(1, { attributes: attrs });

        assert.equal(result.emails.length, 2);
        assert.deepEqual(stub.calls.findByPk[0][1].attributes, attrs);
        assert.equal(stub.calls.findByPk[0][1].include[0].where.removedAt, null);
        assert.equal(stub.calls.findAll.length, 2);
        assert.deepEqual(stub.calls.findAll[0][0].attributes, attrs);
        assert.deepEqual(stub.calls.findAll[1][0].attributes, attrs);
    } finally {
        stub.restore();
    }
});
