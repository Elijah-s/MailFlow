const VALID_PROCESS_ROLES = new Set(['all', 'web', 'worker']);

function normalizeProcessRole(value = process.env.PROCESS_ROLE) {
    const role = String(value || 'all').trim().toLowerCase();
    if (!VALID_PROCESS_ROLES.has(role)) {
        throw new Error(`Invalid PROCESS_ROLE "${value}". Expected one of: all, web, worker`);
    }
    return role;
}

function shouldRunHttpServer(role = normalizeProcessRole()) {
    return normalizeProcessRole(role) !== 'worker';
}

function processBudget(env = process.env) {
    const role = normalizeProcessRole(env.PROCESS_ROLE || 'all');
    const keys = ['DB_POOL_MAX','DB_SOURCE_LOCK_POOL_MAX','DB_OUTBOUND_SEND_LOCK_POOL_MAX','DB_NOTIFICATION_LOCK_POOL_MAX'];
    const worker = [8,6,2,4];
    const limits = [20,10,10,6].map((base, i) => {
        const total = Number(env[keys[i]] || base);
        if (!Number.isSafeInteger(total) || total < (role === 'all' ? 1 : base)) throw new Error('Invalid database budget ' + keys[i]);
        if (role === 'all') return total;
        return role === 'worker' ? worker[i] : Math.floor((total - worker[i]) / 2);
    });
    if (role === 'worker' && (env.WORKER_HTTP_ENABLED === 'true' || env.DISABLE_SCHEDULED_TASKS === 'true')) throw new Error('Invalid worker runtime options');
    return limits;
}

function shouldRunBackgroundTasks(role = normalizeProcessRole()) {
    const normalized = normalizeProcessRole(role);
    return normalized === 'all' || normalized === 'worker';
}

module.exports = {
    processBudget,
    normalizeProcessRole,
    shouldRunHttpServer,
    shouldRunBackgroundTasks,
};
