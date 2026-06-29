const { Op } = require('sequelize');
const { AutoReplyJob, sequelize } = require('../../models');
const config = require('./config');
const engine = require('./engine');

let timer = null;
let running = false;

function buildClaimNextJobSql(tableName = 'AutoReplyJobs') {
    return `
        WITH candidate AS (
            SELECT "id"
            FROM "${tableName}"
            WHERE "status" IN ('queued', 'retrying')
              AND ("nextRunAt" IS NULL OR "nextRunAt" <= :now)
            ORDER BY "priority" ASC, "createdAt" ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        UPDATE "${tableName}" AS job
        SET "status" = 'running',
            "startedAt" = :startedAt,
            "updatedAt" = :startedAt
        FROM candidate
        WHERE job."id" = candidate."id"
        RETURNING job."id"
    `;
}

async function claimNextJob(now = new Date()) {
    if (sequelize.getDialect && sequelize.getDialect() === 'postgres') {
        const [rows] = await sequelize.query(buildClaimNextJobSql(AutoReplyJob.tableName), {
            replacements: { now, startedAt: now },
        });
        return rows?.[0]?.id || null;
    }

    const job = await AutoReplyJob.findOne({
        where: {
            status: ['queued', 'retrying'],
            [Op.or]: [
                { nextRunAt: null },
                { nextRunAt: { [Op.lte]: now } },
            ],
        },
        order: [['priority', 'ASC'], ['createdAt', 'ASC']],
    });
    if (!job) return null;

    const [updated] = await AutoReplyJob.update(
        { status: 'running', startedAt: now, updatedAt: now },
        { where: { id: job.id, status: ['queued', 'retrying'] } }
    );
    return updated > 0 ? job.id : null;
}

async function tick() {
    if (running) return;

    running = true;
    try {
        const current = config.loadConfig();
        if (!current.enabled || current.killSwitch) return;

        const jobId = await claimNextJob();
        if (jobId) await engine.processJob(jobId);
    } catch (error) {
        console.error('[AutoReplyWorker] tick failed:', error.message);
    } finally {
        running = false;
    }
}

function start({ intervalMs = 30000 } = {}) {
    if (timer) return;
    timer = setInterval(tick, intervalMs);
    console.log('[AutoReplyWorker] started');
}

function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    console.log('[AutoReplyWorker] stopped');
}

module.exports = {
    start,
    stop,
    tick,
    claimNextJob,
    _internal: {
        buildClaimNextJobSql,
    },
};
