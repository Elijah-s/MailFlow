const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const serverDir = path.resolve(__dirname, '..');
const repoDir = path.resolve(serverDir, '..');

function loadProductionAuthModules(overrides = {}) {
    const env = {
        ...process.env,
        NODE_ENV: 'production',
        DB_PASSWORD: 'local-config-test-password',
        JWT_SECRET: 'local-config-test-jwt-secret-at-least-32-characters',
        ...overrides,
    };
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete env[key];
    }

    return spawnSync(
        process.execPath,
        ['-e', "require('./middleware/auth'); require('./routes/auth')"],
        { cwd: serverDir, env, encoding: 'utf8' }
    );
}

test('production auth modules start cleanly with JWT_SECRET and validate optional cutoff', () => {
    assert.equal(loadProductionAuthModules().status, 0);

    const missingJwtSecret = loadProductionAuthModules({ JWT_SECRET: undefined });
    assert.notEqual(missingJwtSecret.status, 0);
    assert.match(missingJwtSecret.stderr, /JWT_SECRET/);

    const invalidCutoff = loadProductionAuthModules({ PRIMARY_JWT_QUERY_CUTOFF_AT: 'not-an-iso-date' });
    assert.notEqual(invalidCutoff.status, 0);
    assert.match(invalidCutoff.stderr, /PRIMARY_JWT_QUERY_CUTOFF_AT/);
});

test('versioned deployment configuration declares required auth settings', () => {
    const compose = fs.readFileSync(path.join(repoDir, 'docker-compose.yml'), 'utf8');
    const envExample = fs.readFileSync(path.join(serverDir, '.env.example'), 'utf8');

    for (const name of ['JWT_SECRET', 'JWT_EXPIRES_IN', 'MAIL_ENCRYPTION_KEY']) {
        assert.match(compose, new RegExp(`${name}=\\$\\{${name}`));
        assert.match(envExample, new RegExp(`^${name}=`, 'm'));
    }
});
