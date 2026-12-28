const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('maintenance cannot target translation jobs or usage history', async () => {
    const { runDataRetentionCleanup } = require('../services/dataRetention');
    for (const key of ['translationJobs', 'tokenUsageLogs']) {
        await assert.rejects(
            runDataRetentionCleanup({ targets: [key], models: {}, sequelize: {} }),
            /Unknown retention target|HISTORY_PROTECTED/,
        );
    }
});

test('backup-db.sh exists and does not delete historical archives', () => {
    const script = fs.readFileSync(path.resolve(__dirname, '../../scripts/backup-db.sh'), 'utf8');
    assert.match(script, /pg_dump/);
    assert.equal(script.includes('rm -rf'), false);
});
