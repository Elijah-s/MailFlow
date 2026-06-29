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

test('businessLine values remain case-insensitive', () => {
    assert.equal(resolveBusinessLine('account-a'), 'ACCOUNT_A');
    assert.equal(resolveBusinessLine('account-b'), 'ACCOUNT_B');
    assert.equal(resolveBusinessLine('account-c'), 'ACCOUNT_C');
});

test('businessLine resolution targets account externalCode', async () => {
    const seenCodes = [];
    const accountModel = {
        async findByPk() {
            throw new Error('findByPk should not be used for dynamic businessLine');
        },
        async findOne(query) {
            seenCodes.push(query.where.externalCode);
            return { id: seenCodes.length, externalCode: query.where.externalCode };
        },
    };

    await resolveAccountForBusinessLine('ACCOUNT_A', accountModel);
    await resolveAccountForBusinessLine('ACCOUNT_B', accountModel);

    assert.deepEqual(seenCodes, ['ACCOUNT_A', 'ACCOUNT_B']);
});
