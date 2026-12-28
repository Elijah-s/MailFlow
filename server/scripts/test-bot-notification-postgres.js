#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');

function command(program, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(program, args, { ...options, stdio: options.stdio || ['ignore', 'pipe', 'pipe'] });
        let output = '';
        let errors = '';
        child.stdout?.on('data', chunk => { output += chunk; });
        child.stderr?.on('data', chunk => { errors += chunk; });
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(`${program} exited ${code}: ${(errors + output).slice(-2000)}`)));
    });
}

async function main() {
    const owner = crypto.randomUUID();
    const name = `mailflow-bot-test-${owner.slice(0, 8)}`;
    const database = `bot_notification_test_${owner.slice(0, 8)}`;
    const password = crypto.randomBytes(24).toString('hex');
    let containerId;
    let interrupted = false;
    const interrupt = () => { interrupted = true; };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    try {
        containerId = await command('docker', ['run', '--detach', '--name', name,
            '--label', `com.mailflow.test-owner=${owner}`,
            '--env', 'POSTGRES_USER=bot_test', '--env', 'POSTGRES_PASSWORD', '--env', `POSTGRES_DB=${database}`,
            '--publish', '127.0.0.1::5432', '--mount', 'type=tmpfs,destination=/var/lib/postgresql/data', 'postgres:15-alpine'],
        { env: { ...process.env, POSTGRES_PASSWORD: password } });
        for (let attempt = 0; attempt < 40; attempt += 1) {
            if (interrupted) throw new Error('Test interrupted before startup');
            try {
                await command('docker', ['exec', containerId, 'pg_isready', '-U', 'bot_test', '-d', database]);
                break;
            } catch (error) {
                if (attempt === 39) throw error;
                await new Promise(resolve => setTimeout(resolve, 250));
            }
        }
        const published = await command('docker', ['port', containerId, '5432/tcp']);
        const match = /^127\.0\.0\.1:(\d+)$/.exec(published);
        if (!match) throw new Error('Disposable database is not loopback-bound');
        console.log(`Isolated PostgreSQL ready: ${name}; no persistent database is used.`);
        await command(process.execPath, ['--test', '--test-force-exit', '--test-concurrency=1',
            'tests/botNotificationMultiRobotPostgres.integration.test.js',
            'tests/botNotificationWindowBarrierPostgres.integration.test.js',
            'tests/botNotificationSavepointPostgres.integration.test.js',
            'tests/botNotificationIngressRecoveryPostgres.integration.test.js'], {
            cwd: path.resolve(__dirname, '..'), stdio: 'inherit',
            env: {
                ...process.env, NODE_ENV: 'test', DB_DIALECT: 'postgres', DB_HOST: '127.0.0.1', DB_PORT: match[1],
                DB_NAME: database, DB_USER: 'bot_test', DB_PASSWORD: password, DB_SCHEMA_SYNC: 'none',
                JWT_SECRET: crypto.randomBytes(32).toString('hex'), MAIL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
                BOT_NOTIFICATION_DB_INTEGRATION: '1', BOT_NOTIFICATION_TEST_DATABASE: database,
                DISABLE_SCHEDULED_TASKS: 'true',
            },
        });
        if (interrupted) throw new Error('Test interrupted');
    } finally {
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', interrupt);
        if (containerId) {
            const label = await command('docker', ['inspect', '--format', '{{index .Config.Labels "com.mailflow.test-owner"}}', containerId]);
            // eslint-disable-next-line no-unsafe-finally -- cleanup must stop when container ownership changed
            if (label !== owner) throw new Error('Refusing cleanup: test-container ownership changed');
            await command('docker', ['rm', '--force', '--volumes', containerId]);
            console.log(`Removed owned disposable database: ${name}`);
        }
    }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
