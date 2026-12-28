const test = require('node:test');
const assert = require('node:assert/strict');

const {
    normalizeProcessRole,
    shouldRunHttpServer,
    shouldRunBackgroundTasks,
} = require('../services/processRole');

test('PROCESS_ROLE defaults to all for backward-compatible production startup', () => {
    const original = process.env.PROCESS_ROLE;
    delete process.env.PROCESS_ROLE;
    try {
        assert.equal(normalizeProcessRole(), 'all');
        assert.equal(shouldRunHttpServer('all'), true);
        assert.equal(shouldRunBackgroundTasks('all'), true);
    } finally {
        if (original === undefined) {
            delete process.env.PROCESS_ROLE;
        } else {
            process.env.PROCESS_ROLE = original;
        }
    }
});

test('PROCESS_ROLE=web starts HTTP only', () => {
    assert.equal(normalizeProcessRole('WEB'), 'web');
    assert.equal(shouldRunHttpServer('web'), true);
    assert.equal(shouldRunBackgroundTasks('web'), false);
});

test('PROCESS_ROLE=worker never runs HTTP', () => {
    assert.equal(shouldRunHttpServer('worker', { WORKER_HTTP_ENABLED: 'false' }), false);
    assert.equal(shouldRunHttpServer('worker', { WORKER_HTTP_ENABLED: 'true' }), false);
    assert.equal(shouldRunBackgroundTasks('worker'), true);
});

test('invalid PROCESS_ROLE fails startup loudly', () => {
    assert.throws(() => normalizeProcessRole('frontend'), /Invalid PROCESS_ROLE/);
});

test('double web budget fits the four existing pools exactly', () => {
    const {processBudget} = require('../services/processRole');
    const web = processBudget({PROCESS_ROLE:'web'});
    const worker = processBudget({PROCESS_ROLE:'worker'});
    assert.deepEqual(web.map((n,i) => n*2+worker[i]), processBudget({}));
    assert.throws(() => processBudget({PROCESS_ROLE:'worker', WORKER_HTTP_ENABLED:'true'}));
    assert.throws(() => processBudget({PROCESS_ROLE:'web', DB_POOL_MAX:'19'}));
});

// Fresh module cache. Bootstrap through index.js, with no database, timers or provider traffic.
async function exerciseWorker() {
    const assert = require('node:assert/strict');
    const warnings = [];
    process.on('warning', warning => { if (/circular/i.test(warning.message)) warnings.push(warning.message); });
    require('../utils/ssrfGuard').assertSafeHttpUrl = async () => {};
    const model = require('../models');
    model.initDatabase = async () => {};
    model.sequelize.transaction = async fn => fn({ LOCK: { SHARE: 'SHARE' }, afterCommit() {} });
    model.Email.findByPk = async () => ({ id: 4, body: 'hello', MailAccount: { id: 1, removedAt: null } });
    model.TokenUsageLog.create = async value => value;
    model.TranslationCache.upsert = async value => value;
    const writes = [];
    model.TranslationJob.update = async values => { writes.push(values); return [1]; };
    require('../services/databaseMaintenanceLock').acquireRuntimeDatabaseLease = async () => ({ release: async () => {} });
    require('../services/workerOwnership').claim = async () => ({ epoch: 'fixture', start: async () => {} });
    require('../services/backgroundCommands').start = async () => ({});
    require('node-cron').schedule = () => ({});
    require('../services/knowledgeGap').scheduleKnowledgeGaps = () => null;
    for (const name of ['botNotification/worker', 'botNotification/analysisWorker', 'botNotification/deliveryWorker',
        'replySuggestions/worker', 'replySuggestions/shadowJudge', 'imapIdleService']) {
        require('../services/' + name).start = async () => {};
    }
    require('../services/imapSync').startAttachmentCleanupWorker = () => {};
    const provider = { id: 'fixture', name: 'fixture', models: ['test'], isActive: true,
        apiKey: 'fixture', baseUrl: 'https://translation.invalid/v1' };
    require('../services/aiConfigStore').getAiConfig = () => ({ providers: [provider], targetLanguage: 'zh-CN' });
    const scheduler = require('../services/workloadScheduler');
    scheduler.runFeature = async (_, options) => options.run(options.candidates[0]);
    // The client may have been imported by IMAP. Intercept the platform fetch itself.
    let requests = 0;
    global.fetch = async () => {
        requests++;
        const content = JSON.stringify([{original:'hello',translated:'你好'}]);
        return Response.json({choices:[{message:{content}}]});
    };
    const jobs = require('../services/translationJobs');
    const service = require('../services/translationService');
    const order = [];
    assert.equal(service.isTranslationProviderConfigured(), false);
    jobs.recoverStuckJobs = () => {
        assert.equal(service.isTranslationProviderConfigured(), true, 'provider missing before recovery');
        order.push('recover');
        return Promise.resolve();
    };
    jobs.start = () => {
        assert.equal(service.isTranslationProviderConfigured(), true, 'provider missing before start');
        order.push('start');
    };
    const ready = new Promise(resolve => { require('../services/runtimeMetrics').startProcessMetrics = resolve; });
    require('../index');
    await ready;
    assert.deepEqual(order, ['recover','start']);
    await jobs._runJob({ id: 9, emailId: 4, type: 'body', force: true, executionGeneration: 1 }, {alreadyClaimed:true});
    assert.equal(requests, 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].status, 'succeeded');
    assert.equal(JSON.parse(writes[0].translation)[0].translated, '你好');
    for (const name of ['../app', '../routes/ai', '../routes/ai/translation']) {
        assert.equal(require.cache[require.resolve(name)], undefined, name);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(warnings, []);
}

test('worker bootstrap wires translation before recovery and processes a job without HTTP routes', () => {
    const { spawnSync } = require('node:child_process');
    const result = spawnSync(process.execPath, ['-e', '(' + exerciseWorker.toString() + ')().then(() => { console.log("WORKER_OK"); process.exit(0); }, err => { console.error(err); process.exit(1); })'], {
        cwd: __dirname, timeout: 15000,
        env: { ...process.env, NODE_ENV:'test', PROCESS_ROLE:'worker', DISABLE_SCHEDULED_TASKS:'false', KNOWLEDGE_ENABLED:'false' },
        encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /WORKER_OK/);
});
