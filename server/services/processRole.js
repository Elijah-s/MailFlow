const VALID_PROCESS_ROLES = new Set(['all', 'web', 'worker']);

function normalizeProcessRole(value = process.env.PROCESS_ROLE) {
    const role = String(value || 'all').trim().toLowerCase();
    if (!VALID_PROCESS_ROLES.has(role)) {
        throw new Error(`Invalid PROCESS_ROLE "${value}". Expected one of: all, web, worker`);
    }
    return role;
}

function shouldRunHttpServer(role = normalizeProcessRole(), env = process.env) {
    const normalized = normalizeProcessRole(role);
    if (normalized === 'worker') {
        return env.WORKER_HTTP_ENABLED === 'true';
    }
    return true;
}

function shouldRunBackgroundTasks(role = normalizeProcessRole()) {
    const normalized = normalizeProcessRole(role);
    return normalized === 'all' || normalized === 'worker';
}

module.exports = {
    VALID_PROCESS_ROLES,
    normalizeProcessRole,
    shouldRunHttpServer,
    shouldRunBackgroundTasks,
};
