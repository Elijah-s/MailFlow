const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const requests = new AsyncLocalStorage();
function emit(event, values) {
    if (process.env.MAIL_RUNTIME_METRICS === 'false') return;
    console.info(JSON.stringify({ event, ...values }));
}
function observeRequest(req, res, next) {
    if (process.env.MAIL_RUNTIME_METRICS === 'false') return next();
    const incoming = req.headers['x-request-id'];
    const id = typeof incoming === 'string' && /^[a-f0-9]{32}$/i.test(incoming) ? incoming : randomUUID();
    const stats = { dbCount: 0, dbMs: 0, poolMs: 0 };
    const start = performance.now();
    res.once('finish', () => {
        const ms = Math.round(performance.now() - start);
        if (ms < 500 && res.statusCode < 400 && Math.random() >= 0.05) return;
        // Only registered route templates, never the request URL, query, headers or body.
        const route = typeof req.route?.path === 'string' ? (req.baseUrl || '') + req.route.path : 'unmatched';
        emit('api_latency', { id, method:req.method, route,
            status:res.statusCode, ms, ...stats });
    });
    requests.run(stats, next);
}
function observeDatabase(db, pool) {
    if (typeof db.addHook !== 'function') return;
    for (const [name,field] of [['Query','dbMs'],['PoolAcquire','poolMs']]) {
        const starts = new WeakMap();
        db.addHook('before'+name, (options, query) => {
            const key = query || options;
            if (key && typeof key === 'object' && process.env.MAIL_RUNTIME_METRICS !== 'false') {
                starts.set(key, performance.now());
            }
        });
        db.addHook('after'+name, (first, second) => {
            const key = second || first;
            if (!key || typeof key !== 'object') return;
            const start = starts.get(key);
            if (start === undefined) return;
            starts.delete(key);
            const ms = Math.round(performance.now() - start);
            const stats = requests.getStore();
            if (stats) { stats[field] += ms; if (name === 'Query') stats.dbCount++; }
            if (ms >= 250) emit('database_latency', { pool, operation:name, ms });
        });
    }
}
function startProcessMetrics() {
    if (process.env.MAIL_RUNTIME_METRICS === 'false') return;
    const delay = require('node:perf_hooks').monitorEventLoopDelay({resolution: 50});
    delay.enable();
    const timer = setInterval(() => {
        const { rss, heapUsed } = process.memoryUsage();
        emit('process_health', { rss, heapUsed, loopP95Ms: Math.round(delay.percentile(95)/1e6) });
        delay.reset();
    }, 60000);
    timer.unref();
}
module.exports = { observeRequest, observeDatabase, emit, startProcessMetrics };
