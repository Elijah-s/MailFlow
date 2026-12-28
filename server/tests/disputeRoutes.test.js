const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../models');

const {
    _internal: {
        buildDisputeStatsCountOptions,
        buildEmptyDisputeStats,
        parseOptionalPositiveInteger,
        shouldHideDisputeLogsForAccount,
    },
} = require('../routes/api');

after(async () => {
    await sequelize.close();
});

test('dispute stats count options filter through associated email accountId', () => {
    const options = buildDisputeStatsCountOptions({ hasDispute: true }, 3);

    assert.deepEqual(options.where, { hasDispute: true });
    assert.equal(options.include.length, 1);
    assert.equal(options.include[0].as, 'email');
    assert.deepEqual(options.include[0].attributes, []);
    assert.deepEqual(options.include[0].where, { accountId: 3 });
    assert.equal(options.include[0].required, true);
});

test('global dispute stats still require an operational email account', () => {
    const options = buildDisputeStatsCountOptions({ error: null }, null);

    assert.deepEqual(options.where, { error: null });
    assert.equal(options.include.length, 1);
    assert.equal(options.include[0].required, true);
    assert.equal(options.include[0].include[0].where.removedAt, null);
    assert.equal(options.include[0].include[0].required, true);
});

test('parseOptionalPositiveInteger rejects partial numeric account ids', () => {
    assert.equal(parseOptionalPositiveInteger('3', 'accountId'), 3);
    assert.equal(parseOptionalPositiveInteger('', 'accountId'), null);
    assert.throws(
        () => parseOptionalPositiveInteger('3abc', 'accountId'),
        /accountId 必须是正整数/
    );
});

test('unconfigured scoped dispute accounts use empty stats and hidden logs', () => {
    const missingConfig = {
        accountId: 2,
        accountExternalCode: 'BETA',
        configScope: 'missing',
        configured: false,
    };

    assert.equal(shouldHideDisputeLogsForAccount(2, missingConfig), true);
    assert.equal(shouldHideDisputeLogsForAccount(null, missingConfig), false);
    assert.equal(shouldHideDisputeLogsForAccount(2, { ...missingConfig, configured: true }), false);
    assert.deepEqual(buildEmptyDisputeStats(missingConfig), {
        totalQueries: 0,
        disputeQueries: 0,
        noDisputeQueries: 0,
        errorQueries: 0,
        last24hQueries: 0,
        disputeConfig: missingConfig,
    });
});
