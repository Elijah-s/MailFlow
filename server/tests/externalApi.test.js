const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../models');

const {
    _internal: {
        resolveBusinessLine,
        resolveAccountForBusinessLine,
    },
} = require('../routes/external');

after(async () => {
    await sequelize.close();
});

test('resolveBusinessLine rejects empty input', () => {
    assert.equal(resolveBusinessLine(undefined), null);
});

test('resolveBusinessLine normalizes account codes', () => {
    assert.equal(resolveBusinessLine('account-b'), 'ACCOUNT_B');
    assert.equal(resolveBusinessLine('account-c'), 'ACCOUNT_C');
});

test('resolveBusinessLine normalizes dynamic values', () => {
    assert.equal(resolveBusinessLine('new-line'), 'NEW_LINE');
});

test('resolveAccountForBusinessLine resolves dynamic accounts by externalCode', async () => {
    const calls = [];
    const accountModel = {
        async findByPk(id) {
            calls.push(['findByPk', id]);
            return null;
        },
        async findOne(query) {
            calls.push(['findOne', query.where.externalCode]);
            return { id: 7, externalCode: query.where.externalCode };
        },
    };

    const account = await resolveAccountForBusinessLine('new_line', accountModel);

    assert.deepEqual(account, { id: 7, externalCode: 'NEW_LINE' });
    assert.deepEqual(calls, [['findOne', 'NEW_LINE']]);
});
