#!/usr/bin/env node
'use strict';

if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();
const bcrypt = require('bcrypt');
const { runMigrations } = require('../services/migrationRunner');

async function bootstrapDevelopmentDatabase({ models = require('../models'), nodeEnv = process.env.NODE_ENV, admin } = {}) {
    const { sequelize } = models;
    if (process.env.NODE_ENV === 'production' || nodeEnv === 'production'
        || !['localhost', '127.0.0.1', '::1'].includes(sequelize.config.host)) {
        throw new Error('DEVELOPMENT_BOOTSTRAP_LOCAL_ONLY');
    }
    if (!admin || typeof admin.username !== 'string' || !admin.username.trim() || admin.username.length > 80
        || typeof admin.password !== 'string' || admin.password.length < 16 || Buffer.byteLength(admin.password) > 72) {
        throw new Error('DEVELOPMENT_BOOTSTRAP_ADMIN_REQUIRED: supply an explicit username and a password of at least 16 characters and at most 72 UTF-8 bytes');
    }
    await sequelize.authenticate();
    const [tables] = await sequelize.query(`SELECT c.relname FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
        AND c.relkind IN ('r','p','v','m','f','S')`);
    if (tables.length !== 0) throw new Error('DEVELOPMENT_DATABASE_MUST_BE_EMPTY: use explicit migrations for an existing database');

    await runMigrations({ sequelize, apply: true });
    await models.User.create({
        username: admin.username.trim(),
        displayName: admin.username.trim(),
        password: await bcrypt.hash(admin.password, 12),
        role: 'superadmin',
        department: null,
        isActive: true,
    });
    const result = await runMigrations({ sequelize, apply: false });
    await require('../services/botNotification/schemaGuard').assertNotificationSchema(sequelize);
    return {
        ...result,
        bootstrap: {
            target: 'development-loopback',
            emptyInventorySha256: require('node:crypto').createHash('sha256').update(JSON.stringify(tables)).digest('hex'),
        },
    };
}

function formatBootstrapResult(result) {
    if (result.plan.pending.length) throw new Error('DEVELOPMENT_BOOTSTRAP_MIGRATIONS_PENDING');
    return `[Development Bootstrap] Initialized empty local database; applied=${result.plan.applied.length}, pending=0.`;
}

if (require.main === module) {
    if (process.argv.length !== 3 || process.argv[2] !== '--apply') {
        console.error('Usage: node scripts/bootstrap-development-database.js --apply (empty, loopback development database only)');
        process.exitCode = 1;
    } else {
        bootstrapDevelopmentDatabase({
            admin: {
                username: process.env.BOOTSTRAP_ADMIN_USERNAME,
                password: process.env.BOOTSTRAP_ADMIN_PASSWORD,
            },
        }).then(result => console.log(formatBootstrapResult(result)))
            .catch(error => { console.error(error.message); process.exitCode = 1; })
            .finally(async () => {
                const models = require('../models');
                for (const pool of [models.notificationLockSequelize, models.outboundSendLockSequelize,
                    models.sourceMutationSequelize, models.sequelize]) await pool.close();
            });
    }
}

module.exports = { bootstrapDevelopmentDatabase, formatBootstrapResult };
