const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../models');

const {
    _internal: {
        resolveBusinessLine,
        LEGACY_CODE_ACCOUNT_MAP,
        resolveAccountForBusinessLine,
    },
} = require('../routes/external');

after(async () => {
    await sequelize.close();
});

test('resolveBusinessLine returns null for empty input and normalizes dynamic values', () => {
    assert.equal(resolveBusinessLine(undefined), null);
    assert.equal(resolveBusinessLine('support'), 'SUPPORT');
    assert.equal(resolveBusinessLine('new-line'), 'NEW_LINE');
});

test('no hardcoded legacy business line map is bundled in MailFlow v2', () => {
    assert.deepEqual(LEGACY_CODE_ACCOUNT_MAP, {});
});

test('resolveAccountForBusinessLine resolves accounts dynamically by externalCode', async () => {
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
