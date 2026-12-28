const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const serverDir = path.resolve(__dirname, '..');

test('development startup does not implicitly alter the versioned notification schema', () => {
    const result = spawnSync(process.execPath, ['-e', `
        const models = require('./models');
        let syncCalled=false;
        models.sequelize.authenticate=async()=>{};
        models.sequelize.sync=async()=>{syncCalled=true;};
        models.synchronizeDatabaseSchema().then(()=>console.log(JSON.stringify({syncCalled})));
    `], { cwd: serverDir, env: { ...process.env, NODE_ENV: 'development', DB_SCHEMA_SYNC: '' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /"syncCalled":false/);
});

test('production schema synchronization authenticates without sequelize sync alter', () => {
    const script = `
        const models = require('./models');
        let authenticateCalled = false;
        let syncCalled = false;
        models.sequelize.authenticate = async () => { authenticateCalled = true; };
        models.sequelize.sync = async () => { syncCalled = true; };
        models.synchronizeDatabaseSchema()
            .then(() => {
                console.log(JSON.stringify({ authenticateCalled, syncCalled }));
            })
            .catch(error => {
                console.error(error);
                process.exitCode = 1;
            });
    `;

    const result = spawnSync(process.execPath, ['-e', script], {
        cwd: serverDir,
        env: {
            ...process.env,
            NODE_ENV: 'production',
            DB_PASSWORD: 'test-password',
            DB_SCHEMA_SYNC: 'alter',
        },
        encoding: 'utf8',
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr + result.stdout, /automatic schema sync is disabled/);
    assert.match(result.stdout, /"authenticateCalled":true/);
    assert.match(result.stdout, /"syncCalled":false/);
});
