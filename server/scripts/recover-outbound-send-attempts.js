#!/usr/bin/env node
if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();

const models = require('../models');
const {
    DEFAULT_STALE_AFTER_MS,
    recoverStaleOutboundSendAttempts,
} = require('../services/outboundSendService');
const {
    findExistingOutgoing,
    reconcileOutboundAttempt,
} = require('../services/replyService');

function parsePositiveInteger(value, optionName, maximum = 1000) {
    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
        throw new Error(`${optionName} must be between 1 and ${maximum}`);
    }
    return parsed;
}

function parseNonNegativeInteger(value, optionName) {
    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`${optionName} must be a non-negative integer`);
    }
    return parsed;
}

function parseArgs(argv = process.argv.slice(2)) {
    const options = {
        apply: false,
        limit: 100,
        olderThanMs: DEFAULT_STALE_AFTER_MS,
    };

    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--apply') {
            options.apply = true;
            continue;
        }
        if (argument === '--limit' || argument === '--older-than-ms') {
            const value = argv[index + 1];
            if (value === undefined) throw new Error(`${argument} requires a value`);
            index += 1;
            if (argument === '--limit') {
                options.limit = parsePositiveInteger(value, '--limit');
            } else {
                options.olderThanMs = parseNonNegativeInteger(value, '--older-than-ms');
            }
            continue;
        }
        if (argument.startsWith('--limit=')) {
            options.limit = parsePositiveInteger(argument.slice('--limit='.length), '--limit');
            continue;
        }
        if (argument.startsWith('--older-than-ms=')) {
            options.olderThanMs = parseNonNegativeInteger(
                argument.slice('--older-than-ms='.length),
                '--older-than-ms',
            );
            continue;
        }
        if (argument === '--help' || argument === '-h') {
            options.help = true;
            continue;
        }
        throw new Error(`Unknown option: ${argument}`);
    }

    return options;
}

function formatResult(result) {
    return JSON.stringify({
        event: 'outbound_send_stale_recovery',
        ...result,
    });
}

async function runRecovery({
    argv = process.argv.slice(2),
    dependencies = {
        sequelize: models.sequelize,
        outboundSendLockSequelize: models.outboundSendLockSequelize,
        OutboundSendAttempt: models.OutboundSendAttempt,
    },
    recover = recoverStaleOutboundSendAttempts,
    logger = console,
} = {}) {
    const options = parseArgs(argv);
    if (options.help) {
        logger.log('Usage: node server/scripts/recover-outbound-send-attempts.js [--apply] [--limit N] [--older-than-ms N]');
        return null;
    }

    // These callbacks only inspect/adopt an existing sent copy and finalize
    // local facts. Neither callback has an SMTP dependency.
    const result = await recover({
        apply: options.apply,
        limit: options.limit,
        olderThanMs: options.olderThanMs,
        findExistingOutgoing,
        finalizeSend: reconcileOutboundAttempt,
        dependencies,
    });
    logger.log(formatResult(result));
    return result;
}

async function main() {
    try {
        await runRecovery();
    } finally {
        await Promise.all([
            models.sequelize.close().catch(() => {}),
            models.outboundSendLockSequelize.close().catch(() => {}),
            models.sourceMutationSequelize.close().catch(() => {}),
        ]);
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error('[OutboundRecovery] Failed', error?.code || 'RECOVERY_FAILED');
        process.exitCode = 1;
    });
}

module.exports = {
    formatResult,
    parseArgs,
    runRecovery,
};
