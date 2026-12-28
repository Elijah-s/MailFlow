'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Op } = require('sequelize');

const models = require('../models');
const coreBaseline = require('../migrations/20261228000000-v2-core-schema');
const { runDataRetentionCleanup } = require('../services/dataRetention');
const translationPreloader = require('../services/translationPreloader');
const caseIntake = require('../services/qualityReviewService/caseIntake');
const spamFilter = require('../services/spamFilter');
const botWorker = require('../services/botNotification/worker');
const deliveryWorker = require('../services/botNotification/deliveryWorker');
const analysisWorker = require('../services/botNotification/analysisWorker');
const translationJobs = require('../services/translationJobs');
const conversationStats = require('../services/conversationStats');
const { createSignalCollector } = require('../services/knowledgeGap/signals');
const { executeTool } = require('../services/chatTools');
const weknoraTransport = require('../services/weknoraTransport');
const imapSync = require('../services/imapSync');
const workloadScheduler = require('../services/workloadScheduler');

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

test('v2 baseline schema mirrors model performance indexes cleanly', () => {
    const ddl = coreBaseline._internal.CORE_DDL_STATEMENTS.join('\n');
    assert.equal(coreBaseline.id, '20261228000000-v2-core-schema');
    assert.match(ddl, /CREATE INDEX IF NOT EXISTS "/);
    assert.match(ddl, /email_address_search_trgm_idx/);
    assert.ok(models.Email.options.indexes.length > 0);
});

test('main sequelize pool uses configurable max >= 20 and evict = 10000', () => {
    const pool = models.sequelize.options.pool;
    assert.ok(pool.max >= 20 || Number(process.env.DB_POOL_MAX) === pool.max);
    assert.equal(pool.evict, 10000);
});

test('runDataRetentionCleanup limits expiry to technical caches and sessions', async () => {
    const now = new Date('2026-12-08T03:30:00.000Z');
    const calls = {};

    function makeMockModel(name, totalRows) {
        let remaining = totalRows;
        calls[name] = { findCalls: [], destroyCalls: [] };
        return {
            findAll: async (options) => {
                calls[name].findCalls.push(options);
                const take = Math.min(remaining, options.limit);
                remaining -= take;
                return Array.from({ length: take }, (_, idx) => ({ id: `${name}-${remaining + idx + 1}` }));
            },
            destroy: async (options) => {
                calls[name].destroyCalls.push(options);
                return options.where.id[Op.in].length;
            },
        };
    }

    const mockModels = {
        TranslationJob: makeMockModel('TranslationJob', 5),
        ThreadSummaryCache: makeMockModel('ThreadSummaryCache', 2),
        TokenUsageLog: makeMockModel('TokenUsageLog', 7),
    };

    const summary = await runDataRetentionCleanup({
        models: mockModels,
        now,
        batchSize: 2,
        maxBatches: 2,
        tokenUsageRetentionDays: 90,
    });

    assert.equal(summary.translationJobs, 0);
    assert.equal(summary.tokenUsageLogs, 0);
    assert.equal(summary.threadSummaryCaches, 2);
    assert.equal(summary.totalDeleted, 2);
    assert.deepEqual(summary.errors, []);
    assert.equal(calls.TranslationJob.destroyCalls.length, 0);
    assert.equal(calls.TokenUsageLog.destroyCalls.length, 0);

    const tscWhere = calls.ThreadSummaryCache.findCalls[0].where;
    assert.equal(tscWhere.expiresAt[Op.lt].toISOString(), now.toISOString());

});

test('translationPreloader skips emails with succeeded TranslationJobs even after TranslationCache expires', async (t) => {
    const { hashTranslationText } = require('../utils/translationReuse');
    mockMethod(t, models.Email, 'findAll', async () => [
        { id: 101, subject: 'Hello world', body: 'Please help me', htmlBody: null, folder: 'INBOX', direction: 'incoming', receivedAt: new Date() },
        { id: 102, subject: 'Need invoice', body: 'Where is my invoice?', htmlBody: null, folder: 'INBOX', direction: 'incoming', receivedAt: new Date() },
    ]);
    mockMethod(t, models.TranslationCache, 'findAll', async () => []);
    mockMethod(t, models.TranslationJob, 'findAll', async () => [
        {
            id: 1,
            emailId: 101,
            type: 'body',
            status: 'succeeded',
            isStructured: true,
            targetLanguage: 'zh-CN',
            sourceHash: hashTranslationText('Please help me'),
            translation: JSON.stringify([{ original: 'Please help me', translated: '请帮帮我' }]),
        },
        {
            id: 2,
            emailId: 101,
            type: 'subject',
            status: 'succeeded',
            isStructured: false,
            targetLanguage: 'zh-CN',
            sourceHash: hashTranslationText('Hello world'),
            translation: '你好世界',
        },
        {
            id: 3,
            emailId: 102,
            type: 'subject',
            status: 'succeeded',
            isStructured: false,
            targetLanguage: 'zh-CN',
            sourceHash: hashTranslationText('Need invoice'),
            translation: '需要发票',
        },
    ]);

    const items = await translationPreloader._internal.getEmailsToTranslate(1);
    assert.equal(items.length, 1);
    assert.equal(items[0].email.id, 102);
    assert.equal(items[0].needsBody, true);
    assert.equal(items[0].needsSubject, false);
});

test('caseIntake specifies minimal Email attributes excluding body and htmlBody', async (t) => {
    const emailQueries = [];
    const ticketQueries = [];

    mockMethod(t, models.Email, 'findAll', async (options) => {
        emailQueries.push(options);
        if (options.raw) return [{ id: 50, receivedAt: new Date('2026-12-01T00:00:00Z') }];
        return [{
            id: 50,
            accountId: 3,
            direction: 'incoming',
            from: 'user@example.com',
            receivedAt: new Date('2026-12-01T00:00:00Z'),
            category: 'account_refund',
            assignedTo: 2,
            assignee: { id: 2, username: 'agent1', displayName: 'Agent 1', role: 'agent', department: 'agent' },
            tickets: [],
        }];
    });
    mockMethod(t, models.EmailTicket, 'findAll', async (options) => {
        ticketQueries.push(options);
        return [{
            id: 90,
            emailId: 50,
            category: 'account_refund',
            assignedTo: 2,
            assignee: { id: 2, username: 'agent1', displayName: 'Agent 1', role: 'agent', department: 'agent' },
            email: {
                id: 50,
                accountId: 3,
                direction: 'incoming',
                from: 'user@example.com',
                receivedAt: new Date('2026-12-01T00:00:00Z'),
                category: 'account_refund',
                assignedTo: 2,
            },
        }];
    });

    await caseIntake.canonicalizeTargets({ accountId: 3, emailIds: [50], ticketIds: [90] });

    assert.ok(Array.isArray(emailQueries[0].attributes));
    assert.equal(emailQueries[0].attributes.includes('body'), false);
    assert.equal(emailQueries[0].attributes.includes('htmlBody'), false);

    const emailInclude = ticketQueries[0].include.find(inc => inc.as === 'email');
    assert.ok(Array.isArray(emailInclude.attributes));
    assert.equal(emailInclude.attributes.includes('body'), false);
    assert.equal(emailInclude.attributes.includes('htmlBody'), false);
});

test('spamFilter autoCorrect uses minimal attributes, cooldown, skips when pending empty, and caps deferred map', async (t) => {
    const account = { id: 77701, isActive: true, removedAt: null, folders: ['INBOX'] };
    const findCalls = [];

    spamFilter._internal.resetAutoCorrectCooldown(account.id);
    t.after(() => {
        spamFilter._internal.resetAutoCorrectCooldown(account.id);
        spamFilter._internal.deferredSpamEmailIds.delete('77702');
    });

    mockMethod(t, models.MailAccount, 'findByPk', async () => account);
    mockMethod(t, models.Email, 'findAll', async (options) => {
        findCalls.push(options);
        return [];
    });

    // When no pending spam emails exist, autoCorrect should not run at all.
    const emptyResult = await spamFilter.processAccountSpam(account);
    assert.deepEqual(emptyResult, { analyzed: 0, moved: 0, deferred: 0 });
    assert.equal(findCalls.length, 1);

    // Direct call uses minimal attributes without body/htmlBody and enforces cooldown on second call.
    findCalls.length = 0;
    await spamFilter._internal.autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account);
    await spamFilter._internal.autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account);
    assert.equal(findCalls.length, 1);
    assert.ok(Array.isArray(findCalls[0].attributes));
    assert.equal(findCalls[0].attributes.includes('body'), false);
    assert.equal(findCalls[0].attributes.includes('htmlBody'), false);

    // Deferred map caps at MAX_DEFERRED_SPAM_PER_ACCOUNT.
    const cap = spamFilter._internal.MAX_DEFERRED_SPAM_PER_ACCOUNT;
    for (let i = 1; i <= cap + 25; i += 1) {
        spamFilter._internal.deferSpamEmail(77702, i);
    }
    const deferredMap = spamFilter._internal.deferredSpamEmailIds.get('77702');
    assert.equal(deferredMap.size, cap);
    assert.equal(deferredMap.has(1), false);
    assert.equal(deferredMap.has(cap + 25), true);
});

test('spamFilter blocks private SSRF endpoints before fetch and sends redirect error', async (t) => {
    let fetchCalls = 0;
    let capturedOptions = null;

    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [
        { provider: { id: 'ssrf-test', name: 'Local', apiKey: 'k', baseUrl: 'http://169.254.169.254/v1', isActive: true }, model: 'm1' },
    ]);
    mockMethod(t, global, 'fetch', async (_url, options) => {
        fetchCalls += 1;
        capturedOptions = options;
        return {
            ok: true,
            json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: '{"isLegitimate":true,"confidence":0.95}' } }] }),
        };
    });

    const blocked = await spamFilter.analyzeEmailWithAI({ id: 9001, subject: 'Need help', body: 'Hello' });
    assert.equal(blocked.deferred, true);
    assert.equal(fetchCalls, 0);

    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [
        { provider: { id: 'public-ip', name: 'Public', apiKey: 'k', baseUrl: 'https://1.1.1.1/v1', isActive: true }, model: 'm1' },
    ]);
    mockMethod(t, models.TokenUsageLog, 'create', async () => ({}));
    const allowed = await spamFilter.analyzeEmailWithAI({ id: 9002, subject: 'Need help', body: 'Hello' });
    assert.equal(allowed.isLegitimate, true);
    assert.equal(fetchCalls, 1);
    assert.equal(capturedOptions.redirect, 'error');
});

test('botNotification workers enforce enabled pre-check, active child EXISTS, and IN active statuses', async () => {
    // 1. worker.js checks config.enabled before peekEvent
    let eventPeeked = false;
    const disabledRes = await botWorker.aggregateOneWindow({
        models: {
            BotNotificationConfig: { findOne: async () => ({ enabled: false }) },
            BotNotificationEvent: { findOne: async () => { eventPeeked = true; return null; } },
        },
        sequelize: { transaction: async (_opts, cb) => cb({ id: 'tx' }) },
    });
    assert.equal(disabledRes.status, 'disabled');
    assert.equal(eventPeeked, false);

    // 2. deliveryWorker.js gates terminal base deliveries behind active analysis child EXISTS
    const whereObj = deliveryWorker._internal.deliveryReconcileWhere(new Date('2026-12-08T00:00:00Z'));
    const terminalBranch = whereObj[Op.and][1][Op.or][1];
    const childExistsSql = String(terminalBranch[Op.and][0].val || '');
    assert.match(childExistsSql, /EXISTS \(SELECT 1 FROM "BotNotificationDeliveries" AS child/);
    assert.match(childExistsSql, /child\."parentDeliveryId" = "BotNotificationDelivery"\."id"/);

    // 3. analysisWorker.js uses status IN ('queued', 'analyzing', 'retrying_analysis')
    let capturedAnalysisWhere = null;
    await analysisWorker.reconcileJobs({
        models: {
            BotNotificationConfig: { findByPk: async () => ({ enabled: true, activationEpoch: '1' }) },
            BotNotificationBatch: { name: 'BotNotificationBatch' },
            BotNotificationAnalysisJob: {
                findAll: async (options) => {
                    capturedAnalysisWhere = options.where;
                    return [];
                },
            },
        },
        sequelize: { transaction: async cb => cb({ id: 'tx', LOCK: { UPDATE: 'UPDATE' } }) },
        now: () => new Date('2026-12-08T00:00:00Z'),
    });
    assert.deepEqual(capturedAnalysisWhere.status[Op.in], ['queued', 'analyzing', 'retrying_analysis']);
    assert.equal(capturedAnalysisWhere.status[Op.notIn], undefined);
});

test('translationJobs claim SQL locks only job rows with FOR UPDATE OF job SKIP LOCKED', () => {
    const sql = translationJobs._internal.buildClaimPendingJobsSql('TranslationJobs');
    assert.match(sql, /FOR UPDATE OF job SKIP LOCKED/);
});

test('conversationStats scopes replies CTE to incoming email IDs', async (t) => {
    let capturedSql = '';
    mockMethod(t, models.sequelize, 'query', async (sql) => {
        capturedSql = sql;
        return [{}];
    });
    mockMethod(t, models.EmailCategory, 'findAll', async () => []);

    await conversationStats.getConversationOverviewStats({
        periodStart: new Date('2026-11-01T00:00:00Z'),
        periodEnd: new Date('2026-12-01T00:00:00Z'),
    });

    assert.match(capturedSql, /o\."replyTo" IN \(SELECT id FROM incoming\)/);
});

test('knowledgeGap signals collector batches lookup and bulkCreate with ignoreDuplicates', async () => {
    const now = new Date('2026-12-08T00:00:00Z');
    const recent = new Date('2026-12-07T00:00:00Z');
    let findAllCalls = 0;
    const bulkCalls = [];

    const mockModels = {
        KnowledgeMailboxSource: { findAll: async () => [{ accountId: 1, enabled: true, knowledgeBaseIds: ['kb-1'] }] },
        MailAccount: { findAll: async () => [{ id: 1 }] },
        KnowledgeQaMessage: {
            findAll: async () => [
                { id: '10', accountId: 1, mode: 'question', question: 'Q1', noMatch: true, createdAt: recent, updatedAt: recent },
                { id: '11', accountId: 1, mode: 'analyze', issues: ['Q2', 'Q3'], noMatch: true, createdAt: recent, updatedAt: recent },
            ],
        },
        ReplySuggestion: {
            findAll: async () => [
                { id: '20', accountId: 1, issues: ['Q4'], references: [], createdAt: recent },
            ],
        },
        KnowledgeGapSignal: {
            findAll: async () => {
                findAllCalls += 1;
                return [{ source: 'no_match', sourceId: '10' }];
            },
            findOne: async () => assert.fail('must not call findOne in loop'),
            findOrCreate: async () => assert.fail('must not call findOrCreate when bulkCreate exists'),
            bulkCreate: async (rows, options) => {
                bulkCalls.push({ rows, options });
                return rows.map((row, idx) => ({ id: idx + 1, ...row }));
            },
        },
    };

    const collect = createSignalCollector({ models: mockModels });
    const inserted = await collect({ now });

    assert.equal(findAllCalls, 1);
    assert.equal(bulkCalls.length, 1);
    assert.equal(bulkCalls[0].options.ignoreDuplicates, true);
    assert.equal(inserted, 3);
    assert.deepEqual(
        bulkCalls[0].rows.map(r => [r.source, r.sourceId]),
        [['no_match', '11:1'], ['no_match', '11:2'], ['suggestion', '20:1']],
    );
});

test('chatTools get_agent_stats uses batched unified replay queries instead of per-agent count loops', async (t) => {
    let ticketFindAllCalls = 0;
    let eventFindAllCalls = 0;

    mockMethod(t, models.AuditLog, 'findAll', async () => []);
    mockMethod(t, models.PersonnelGroup, 'findAll', async () => [
        { id: '10', kind: 'customer_service' },
        { id: '20', kind: 'support' },
    ]);

    mockMethod(t, models.User, 'findAll', async () => [
        {
            id: 1,
            username: 'a1',
            displayName: 'Alice',
            role: 'agent',
            department: 'agent',
            isActive: true,
            personnelGroupMembership: { groupId: '10', position: 'member', allowEmailAssignment: false, group: { id: '10', name: '客服一组', kind: 'customer_service', isActive: true } },
        },
        {
            id: 2,
            username: 'a2',
            displayName: 'Bob',
            role: 'superadmin',
            department: null,
            isActive: true,
            personnelGroupMembership: null,
        },
        {
            id: 3,
            username: 's3',
            displayName: 'Carol',
            role: 'agent',
            department: 'support',
            isActive: true,
            personnelGroupMembership: { groupId: '20', position: null, allowEmailAssignment: true, group: { id: '20', name: '支持组', kind: 'support', isActive: true } },
        },
    ]);
    mockMethod(t, models.EmailTicket, 'count', async () => {
        assert.fail('must not call EmailTicket.count in per-agent loop');
    });
    const nowIso = new Date().toISOString();
    mockMethod(t, models.EmailProcessingEvent, 'findAll', async () => {
        eventFindAllCalls += 1;
        if (eventFindAllCalls === 1) return [{ ticketId: 101 }, { ticketId: 102 }];
        return [
            { id: 1, ticketId: 101, emailId: 201, actorUserId: 2, eventType: 'assigned', eventAt: nowIso, metadata: { assigneeId: 1, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
            { id: 2, ticketId: 101, emailId: 201, actorUserId: 1, eventType: 'reply_sent', eventAt: nowIso, metadata: { actorGroupKind: 'customer_service' } },
            { id: 3, ticketId: 102, emailId: 202, actorUserId: 2, eventType: 'assigned', eventAt: nowIso, metadata: { assigneeId: 3, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
        ];
    });
    mockMethod(t, models.EmailTicket, 'findAll', async () => {
        ticketFindAllCalls += 1;
        if (ticketFindAllCalls === 1) return [{ id: 101 }, { id: 102 }];
        return [
            { id: 101, emailId: 201, assignedTo: 1, assignedAt: nowIso, emailStatus: 'resolved', handlingStatus: 'replied_closed', isReplied: true, isForwarded: false },
            { id: 102, emailId: 202, assignedTo: 3, assignedAt: nowIso, emailStatus: 'assigned', handlingStatus: null, isReplied: false, isForwarded: false },
        ];
    });

    const result = await executeTool('get_agent_stats', { period: '7d' });

    assert.equal(ticketFindAllCalls, 2);
    assert.equal(eventFindAllCalls, 2);
    assert.equal(result.agentCount, 3);
    assert.deepEqual(result.agents[0], {
        userId: 1,
        name: 'Alice',
        role: '客服',
        groupKind: 'customer_service',
        assignedCount: 1,
        completedAssignedCount: 1,
        actualHandledCount: 1,
        handledCount: 1,
        pendingCount: 0,
        completionRate: '100.0%',
    });
    assert.deepEqual(result.agents[1], {
        userId: 2,
        name: 'Bob',
        role: '超级管理员',
        groupKind: 'superadmin',
        assignedCount: 0,
        completedAssignedCount: 0,
        actualHandledCount: 0,
        handledCount: 0,
        pendingCount: 0,
        completionRate: 'N/A',
    });
    assert.deepEqual(result.agents[2], {
        userId: 3,
        name: 'Carol',
        role: '支持组',
        groupKind: 'support',
        assignedCount: 1,
        completedAssignedCount: 0,
        actualHandledCount: 0,
        handledCount: 0,
        pendingCount: 1,
        completionRate: '0.0%',
    });
});

test('weknoraTransport caches key and CA file reads by path and mtimeMs', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weknora-cache-'));
    const keyFile = path.join(dir, 'key.txt');
    const caFile = path.join(dir, 'ca.pem');
    fs.writeFileSync(keyFile, 'key-v1\n');
    fs.writeFileSync(caFile, 'ca-v1');

    const saved = {
        KNOWLEDGE_WEKNORA_BASE_URL: process.env.KNOWLEDGE_WEKNORA_BASE_URL,
        KNOWLEDGE_WEKNORA_API_KEY_FILE: process.env.KNOWLEDGE_WEKNORA_API_KEY_FILE,
        KNOWLEDGE_WEKNORA_CA_FILE: process.env.KNOWLEDGE_WEKNORA_CA_FILE,
    };
    process.env.KNOWLEDGE_WEKNORA_BASE_URL = 'https://weknora.example.test';
    process.env.KNOWLEDGE_WEKNORA_API_KEY_FILE = keyFile;
    process.env.KNOWLEDGE_WEKNORA_CA_FILE = caFile;
    weknoraTransport._internal.clearFileCache();

    t.after(() => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        weknoraTransport._internal.clearFileCache();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    let readFileCalls = 0;
    const origReadFile = fs.promises.readFile;
    mockMethod(t, fs.promises, 'readFile', async (...args) => {
        readFileCalls += 1;
        return origReadFile.apply(fs.promises, args);
    });

    const first = await weknoraTransport._internal.readConfig();
    const second = await weknoraTransport._internal.readConfig();
    assert.equal(first.apiKey, 'key-v1');
    assert.equal(second.apiKey, 'key-v1');
    assert.equal(first.ca.toString('utf8'), 'ca-v1');
    assert.equal(readFileCalls, 2);

    // Mutate key file with a distinct mtime/size and confirm cache invalidation
    fs.writeFileSync(keyFile, 'key-v2-updated\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(keyFile, future, future);

    const third = await weknoraTransport._internal.readConfig();
    assert.equal(third.apiKey, 'key-v2-updated');
    assert.equal(readFileCalls, 3);
});

test('imapSync historyMethods chunks raw-body sequence and UID fetches into batches of 25', async (t) => {
    const seqRanges = [];
    const uidChunks = [];

    mockMethod(t, imapSync, 'processMessageWithOutcome', async (item) => ({
        status: 'saved',
        uid: item.attributes.uid,
    }));

    const seqConnection = {
        imap: {
            seq: {
                fetch: (range) => {
                    seqRanges.push(range);
                    const emitter = new EventEmitter();
                    setImmediate(() => {
                        const [start, end] = range.split(':').map(Number);
                        for (let seq = start; seq <= end; seq += 1) {
                            const msg = new EventEmitter();
                            emitter.emit('message', msg, seq);
                            msg.emit('attributes', { uid: seq + 1000 });
                            msg.emit('end');
                        }
                        emitter.emit('end');
                    });
                    return emitter;
                },
            },
        },
        end() {},
    };

    const seqResult = await imapSync.fetchAndProcessSequenceRange({
        connection: seqConnection,
        account: { id: 1, email: 'a@example.test' },
        folderName: 'INBOX',
        seqStart: 1,
        seqEnd: 60,
    });

    assert.deepEqual(seqRanges, ['1:25', '26:50', '51:60']);
    assert.equal(seqResult.processedCount, 60);

    const uidList = Array.from({ length: 60 }, (_, idx) => idx + 1);
    const uidConnection = {
        imap: {
            search: (_criteria, cb) => cb(null, uidList),
        },
        search: async (criteria) => {
            const list = criteria[0][1].split(',').map(Number);
            uidChunks.push(list.length);
            return list.map(uid => ({ attributes: { uid }, parts: [] }));
        },
        end() {},
    };

    const uidResult = await imapSync.fetchAndProcessUidRange({
        connection: uidConnection,
        account: { id: 1, email: 'a@example.test' },
        folderName: 'INBOX',
        windowStart: 1,
        windowEnd: 60,
    });

    assert.deepEqual(uidChunks, [25, 25, 10]);
    assert.equal(uidResult.processedCount, 60);
});
