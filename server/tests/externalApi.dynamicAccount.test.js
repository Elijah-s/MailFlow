const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../models');

const {
    _internal: {
        resolveAccountForBusinessLine,
    },
} = require('../routes/external');

after(async () => {
    await sequelize.close();
});

test('dynamic businessLine values resolve by externalCode', async () => {
    const calls = [];
    const accountModel = {
        async findByPk() {
            throw new Error('findByPk should not be used for dynamic businessLine');
        },
        async findOne(query) {
            calls.push(query.where.externalCode);
            return { id: 9, externalCode: query.where.externalCode };
        },
    };

    const account = await resolveAccountForBusinessLine('new-customer', accountModel);

    assert.deepEqual(account, { id: 9, externalCode: 'NEW_CUSTOMER' });
    assert.deepEqual(calls, ['NEW_CUSTOMER']);
});
