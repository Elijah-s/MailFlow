const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAccountExternalCode } = require('../utils/externalAccounts');

test('historical accounts backfill unique dynamic codes', async () => {
    const assigned = new Map();
    const findAccountByCode = async (candidate) => assigned.get(candidate) || null;

    const accountA = await buildAccountExternalCode({
        accountId: 1,
        email: 'contact@example.com',
        requestedCode: null,
        findAccountByCode,
    });
    assigned.set(accountA, { id: 1 });

    const accountB = await buildAccountExternalCode({
        accountId: 2,
        email: 'contact@example-product.test',
        requestedCode: null,
        findAccountByCode,
    });
    assigned.set(accountB, { id: 2 });

    const dynamicA = await buildAccountExternalCode({
        accountId: 7,
        email: 'support@example-line.test',
        requestedCode: null,
        findAccountByCode,
    });
    assigned.set(dynamicA, { id: 7 });

    const dynamicB = await buildAccountExternalCode({
        accountId: 8,
        email: 'ops@example-line.test',
        requestedCode: null,
        findAccountByCode,
    });

    assert.equal(accountA, 'EXAMPLE');
    assert.equal(accountB, 'EXAMPLE_PRODUCT');
    assert.equal(dynamicA, 'EXAMPLE_LINE');
    assert.equal(dynamicB, 'EXAMPLE_LINE_2');
});
