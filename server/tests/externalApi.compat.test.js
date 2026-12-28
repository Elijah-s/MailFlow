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

test('businessLine normalization remains case-insensitive', () => {
    assert.equal(resolveBusinessLine('support'), 'SUPPORT');
    assert.equal(resolveBusinessLine('BiLLing'), 'BILLING');
    assert.equal(resolveBusinessLine('product-alpha'), 'PRODUCT_ALPHA');
});

test('businessLine resolution queries MailAccount by normalized externalCode', async () => {
    const seenCodes = [];
    const accountModel = {
        async findOne(query) {
            seenCodes.push(query.where.externalCode);
            return { id: seenCodes.length, externalCode: query.where.externalCode };
        },
    };

    const first = await resolveAccountForBusinessLine('support', accountModel);
    const second = await resolveAccountForBusinessLine('billing', accountModel);

    assert.deepEqual(seenCodes, ['SUPPORT', 'BILLING']);
    assert.equal(first.externalCode, 'SUPPORT');
    assert.equal(second.externalCode, 'BILLING');
});
