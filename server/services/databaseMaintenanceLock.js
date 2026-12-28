'use strict';

const {
    acquireAdvisorySharedLock,
    tryAcquireTransactionAdvisoryLock,
} = require('./dbLocks');

const DATABASE_MAINTENANCE_LOCK_NAME = 'mailflow:database-maintenance:v1';
const RUNTIME_LEASE_HEARTBEAT_MS = 10000;
const RUNTIME_LEASE_HEARTBEAT_TIMEOUT_MS = 5000;

function acquireRuntimeDatabaseLease(lockSequelize, options = {}) {
    return acquireAdvisorySharedLock(lockSequelize, DATABASE_MAINTENANCE_LOCK_NAME, {
        heartbeatIntervalMs: RUNTIME_LEASE_HEARTBEAT_MS,
        heartbeatTimeoutMs: RUNTIME_LEASE_HEARTBEAT_TIMEOUT_MS,
        ...options,
    });
}

function tryAcquireDatabaseMaintenanceLock(sequelize, transaction) {
    return tryAcquireTransactionAdvisoryLock(
        sequelize,
        DATABASE_MAINTENANCE_LOCK_NAME,
        transaction,
    );
}

module.exports = {
    acquireRuntimeDatabaseLease,
    tryAcquireDatabaseMaintenanceLock,
};
