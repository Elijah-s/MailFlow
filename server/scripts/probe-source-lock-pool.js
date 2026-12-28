#!/usr/bin/env node
if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();

const { QueryTypes } = require('sequelize');
const { sequelize, sourceMutationSequelize } = require('../models');
const { acquireAdvisoryLock } = require('../services/dbLocks');

const APPLICATION_NAME = 'mailflow-source-mutation-locks';
const DEFAULT_LOCK_COUNT = 5;

function combineErrors(message, errors) {
    const filtered = errors.filter(Boolean);
    if (filtered.length === 0) return null;
    if (filtered.length === 1) return filtered[0];
    return new AggregateError(filtered, message);
}

function parseLockCount(argv) {
    const index = argv.indexOf('--locks');
    if (index === -1) return DEFAULT_LOCK_COUNT;

    const value = Number.parseInt(String(argv[index + 1] || ''), 10);
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error('--locks must be a positive integer');
    }
    return value;
}

async function runProbe(lockCount, {
    businessSequelize = sequelize,
    lockSequelize = sourceMutationSequelize,
    acquireLock = acquireAdvisoryLock,
    log = console.log,
} = {}) {
    const sourcePoolMax = lockSequelize.options.pool.max;
    if (lockCount > sourcePoolMax) {
        throw new Error(`requested locks (${lockCount}) exceed source pool max (${sourcePoolMax})`);
    }
    if (lockSequelize === businessSequelize) {
        throw new Error('source mutation and business queries share one Sequelize instance');
    }

    const probeId = `${Date.now()}:${process.pid}`;
    const acquisitionResults = await Promise.allSettled(
        Array.from({ length: lockCount }, (_, index) => acquireLock(
            lockSequelize,
            `deployment-source-lock-pool-probe:${probeId}:${index}`,
        )),
    );
    const locks = acquisitionResults
        .filter(result => result.status === 'fulfilled')
        .map(result => result.value);
    const acquisitionErrors = acquisitionResults
        .filter(result => result.status === 'rejected')
        .map(result => result.reason);

    let verificationError = null;
    let observedConnections = null;
    if (acquisitionErrors.length === 0) {
        try {
            const businessRows = await businessSequelize.query('SELECT 1 AS "value"', {
                type: QueryTypes.SELECT,
                raw: true,
            });
            if (Number(businessRows[0]?.value) !== 1) {
                throw new Error('business pool SELECT 1 returned an unexpected result');
            }

            const activityRows = await businessSequelize.query(`
                SELECT COUNT(*)::integer AS "count"
                FROM pg_stat_activity
                WHERE datname = current_database()
                  AND application_name = :applicationName
                  AND client_addr IS NOT DISTINCT FROM inet_client_addr()
            `, {
                replacements: { applicationName: APPLICATION_NAME },
                type: QueryTypes.SELECT,
                raw: true,
            });
            observedConnections = Number(activityRows[0]?.count);
            if (!Number.isFinite(observedConnections) || observedConnections !== lockCount) {
                throw new Error(
                    `expected exactly ${lockCount} source-lock connections, observed ${observedConnections}`,
                );
            }
        } catch (error) {
            verificationError = error;
        }
    }

    const releaseResults = await Promise.allSettled(locks.map(lock => lock.release()));
    const releaseErrors = releaseResults
        .filter(result => result.status === 'rejected')
        .map(result => result.reason);
    const probeError = combineErrors(
        'Source lock pool acquisition, verification, or release failed',
        [...acquisitionErrors, verificationError, ...releaseErrors],
    );
    if (probeError) throw probeError;

    log(
        `[Source Lock Pool Probe] PASSED locks=${lockCount} `
        + `sourcePoolMax=${sourcePoolMax} observedConnections=${observedConnections} businessSelect=ok`,
    );
}

async function main() {
    await runProbe(parseLockCount(process.argv.slice(2)));
}

async function closeDatabasePools({
    businessSequelize = sequelize,
    lockSequelize = sourceMutationSequelize,
} = {}) {
    const closeResults = await Promise.allSettled([
        businessSequelize.close(),
        lockSequelize.close(),
    ]);
    const closeErrors = closeResults
        .filter(result => result.status === 'rejected')
        .map(result => result.reason);
    const closeError = combineErrors('Failed to close probe database pools', closeErrors);
    if (closeError) throw closeError;
}

async function runCli() {
    let probeError = null;
    try {
        await main();
    } catch (error) {
        probeError = error;
    }

    let closeError = null;
    try {
        await closeDatabasePools();
    } catch (error) {
        closeError = error;
    }

    const error = combineErrors(
        'Source lock pool probe execution failed',
        [probeError, closeError],
    );
    if (error) throw error;
}

if (require.main === module) {
    runCli()
        .catch(error => {
            console.error('[Source Lock Pool Probe] FAILED:', error.message || error);
            process.exitCode = 1;
        });
}

module.exports = {
    closeDatabasePools,
    combineErrors,
    parseLockCount,
    runProbe,
};
