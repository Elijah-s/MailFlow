const { advisoryLockKeyParts } = require('../dbLocks');
const { codedError, parseRobotId } = require('./robotContract');

const CONTROL_LOCK_NAME = 'bot-notification.control.v2';
const ROBOT_LOCK_PREFIX = 'bot-notification.robot.';
const SEND_SLOT_LOCK_PREFIX = 'bot-notification.send-slot.';
const SEND_SLOT_COUNT = 4;
const DEFAULT_POLL_MS = 100;

const SQL = Object.freeze({
    exclusive: Object.freeze({
        tryAcquire: 'SELECT pg_try_advisory_lock($1, $2) AS "acquired"',
        release: 'SELECT pg_advisory_unlock($1, $2) AS "unlocked"',
    }),
    shared: Object.freeze({
        tryAcquire: 'SELECT pg_try_advisory_lock_shared($1, $2) AS "acquired"',
        release: 'SELECT pg_advisory_unlock_shared($1, $2) AS "unlocked"',
    }),
});

function isTrue(value) {
    return value === true || value === 't';
}

function isPostgres(sequelize) {
    try {
        return typeof sequelize?.getDialect === 'function' && sequelize.getDialect() === 'postgres';
    } catch {
        return false;
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function unavailablePoolError(cause = null) {
    const error = codedError('BOT_NOTIFICATION_LOCK_POOL_MISSING', 503);
    if (cause) error.cause = cause;
    return error;
}

function defaultLockSequelize() {
    const defaultModels = require('../../models');
    return defaultModels.notificationLockSequelize;
}

function resolveLockSequelize(options) {
    const hasExplicitPool = Object.prototype.hasOwnProperty.call(options, 'lockSequelize');
    const lockSequelize = hasExplicitPool && options.lockSequelize !== undefined
        ? options.lockSequelize
        : defaultLockSequelize();
    if (!lockSequelize) throw unavailablePoolError();
    if (!isPostgres(lockSequelize)) throw unavailablePoolError();
    const manager = lockSequelize.connectionManager;
    if (
        typeof manager?.getConnection !== 'function'
        || typeof manager.releaseConnection !== 'function'
        || typeof manager.destroyConnection !== 'function'
    ) {
        throw unavailablePoolError();
    }
    return lockSequelize;
}

async function query(connection, sql, values) {
    const result = await connection.query(sql, values);
    return Array.isArray(result?.rows) ? result.rows : [];
}

async function releaseConnection(sequelize, connection) {
    await sequelize.connectionManager.releaseConnection(connection);
}

async function destroyConnection(sequelize, connection) {
    await sequelize.connectionManager.destroyConnection(connection);
}

async function getLockConnection(sequelize) {
    let connection;
    try {
        connection = await sequelize.connectionManager.getConnection({ type: 'WRITE' });
    } catch (error) {
        throw unavailablePoolError(error);
    }
    if (!connection || typeof connection.query !== 'function') {
        if (connection) await destroyConnection(sequelize, connection).catch(() => {});
        throw unavailablePoolError();
    }
    return connection;
}

function lockSpec(name, mode) {
    const [key1, key2] = advisoryLockKeyParts(name);
    return { name, mode, key1, key2 };
}

function robotLockName(robotId) {
    return `${ROBOT_LOCK_PREFIX}${robotId}.v2`;
}

function sendSlotLockName(index) {
    return `${SEND_SLOT_LOCK_PREFIX}${index}.v2`;
}

function buildRequiredPlan({ robotId, globalExclusive }) {
    const plan = [lockSpec(CONTROL_LOCK_NAME, globalExclusive ? 'exclusive' : 'shared')];
    if (robotId != null) plan.push(lockSpec(robotLockName(parseRobotId(String(robotId))), 'exclusive'));
    return plan;
}

async function tryAcquireOne(connection, spec) {
    const rows = await query(connection, SQL[spec.mode].tryAcquire, [spec.key1, spec.key2]);
    return isTrue(rows[0]?.acquired);
}

async function releaseHeldLocks({ sequelize, connection, held }) {
    let ok = true;
    let firstError = null;
    for (const spec of [...held].reverse()) {
        try {
            const rows = await query(connection, SQL[spec.mode].release, [spec.key1, spec.key2]);
            if (!isTrue(rows[0]?.unlocked)) {
                ok = false;
                firstError ||= codedError('BOT_NOTIFICATION_GATE_RELEASE_FAILED', 500);
            }
        } catch (error) {
            ok = false;
            firstError ||= error;
        }
    }
    if (!ok) {
        await destroyConnection(sequelize, connection).catch(() => {});
        throw firstError || codedError('BOT_NOTIFICATION_GATE_RELEASE_FAILED', 500);
    }
    await releaseConnection(sequelize, connection);
}

function createGate({ sequelize, connection, held }) {
    const controller = new AbortController();
    let state = 'held';
    let releasePromise = null;

    const detach = () => {
        connection.removeListener?.('error', onError);
        connection.removeListener?.('end', onEnd);
    };
    const markLost = (error) => {
        if (state !== 'held') return;
        state = 'lost';
        detach();
        controller.abort(error || codedError('BOT_NOTIFICATION_GATE_LOST', 409));
        destroyConnection(sequelize, connection).catch(() => {});
    };
    const onError = error => markLost(error instanceof Error ? error : codedError('BOT_NOTIFICATION_GATE_LOST', 409));
    const onEnd = () => markLost(codedError('BOT_NOTIFICATION_GATE_LOST', 409));

    connection.once?.('error', onError);
    connection.once?.('end', onEnd);

    return {
        acquired: true,
        signal: controller.signal,
        assertHeld: () => {
            if (state !== 'held' || controller.signal.aborted) {
                throw codedError('BOT_NOTIFICATION_GATE_LOST', 409);
            }
        },
        release: async () => {
            if (releasePromise) return releasePromise;
            if (state === 'lost') return undefined;
            state = 'releasing';
            detach();
            releasePromise = releaseHeldLocks({ sequelize, connection, held })
                .finally(() => { state = 'released'; });
            return releasePromise;
        },
    };
}

function notAcquiredGate() {
    return {
        acquired: false,
        signal: new AbortController().signal,
        assertHeld: () => { throw codedError('ROBOT_BUSY', 409); },
        release: async () => {},
    };
}

async function tryAcquireBundle({ lockSequelize, robotId, globalExclusive, send }) {
    const sequelize = lockSequelize;
    const connection = await getLockConnection(sequelize);
    const held = [];
    try {
        for (const spec of buildRequiredPlan({ robotId, globalExclusive })) {
            if (!await tryAcquireOne(connection, spec)) {
                await releaseHeldLocks({ sequelize, connection, held });
                return notAcquiredGate();
            }
            held.push(spec);
        }

        if (send) {
            if (robotId == null) throw codedError('ROBOT_NOT_FOUND', 404);
            let slot = null;
            for (let index = 0; index < SEND_SLOT_COUNT; index += 1) {
                const spec = lockSpec(sendSlotLockName(index), 'exclusive');
                if (await tryAcquireOne(connection, spec)) {
                    slot = spec;
                    break;
                }
            }
            if (!slot) {
                await releaseHeldLocks({ sequelize, connection, held });
                return notAcquiredGate();
            }
            held.push(slot);
        }

        return createGate({ sequelize, connection, held });
    } catch (error) {
        await destroyConnection(sequelize, connection).catch(() => {});
        throw error;
    }
}

async function acquireNotificationGate(options = {}) {
    const {
        robotId,
        globalExclusive = false,
        send = false,
        waitMs = 0,
    } = options;
    const lockSequelize = resolveLockSequelize(options);
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);

    while (true) {
        const gate = await tryAcquireBundle({ lockSequelize, robotId, globalExclusive, send });
        if (gate.acquired || waitMs <= 0 || Date.now() >= deadline) return gate;
        await sleep(Math.min(DEFAULT_POLL_MS, Math.max(1, deadline - Date.now())));
    }
}

module.exports = {
    acquireNotificationGate,
    _internal: {
        CONTROL_LOCK_NAME,
        SEND_SLOT_COUNT,
        buildRequiredPlan,
        robotLockName,
        sendSlotLockName,
    },
};
