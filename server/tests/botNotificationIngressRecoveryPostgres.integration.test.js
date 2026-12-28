const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const models = require('../models');
const { sequelize } = models;
const eventService = require('../services/botNotification/eventService');
const { processAccountSpam, getPendingSpamCount,
    _internal: { restoreLegitimateEmailToInbox, selectPendingSpamEmails,
        autoCorrectPreviouslyMisclassifiedUnsubscribeEmails } } = require('../services/spamFilter');
const { hasManualSpamDecision } = require('../utils/manualSpamDecision');
const { buildAgentProcessingStats } = require('../utils/agentProcessingStats');
const workloadScheduler = require('../services/workloadScheduler');
const imapSync = require('../services/imapSync');

const enabled = process.env.BOT_NOTIFICATION_DB_INTEGRATION === '1';
const integration = enabled ? test : test.skip;
const analysis = { isLegitimate: true, confidence: 0.95, analyzedAt: '2026-10-12T00:00:00.000Z' };

async function createEmail(extra = {}, transaction) {
    return models.Email.create({
        messageId: `<${randomUUID()}@example.invalid>`,
        accountId: 100, from: 'sender@example.invalid', to: 'support@example.invalid',
        subject: 'Isolated support fixture', body: 'Fixture only', folder: 'INBOX',
        receivedAt: new Date('2026-10-11T00:00:00Z'), direction: 'incoming', ...extra,
    }, { transaction });
}

function ingress(emailId, transaction, extra = {}) {
    return eventService.recordIngressFact({
        emailId, accountId: 100, source: 'idle', windowKind: 'live_uid_tail',
        notificationEligibility: 'live_new', transaction, ...extra,
    });
}

function restore(email) {
    return restoreLegitimateEmailToInbox(email, 'INBOX', {
        expectedSpamAnalyzed: false,
        emailPatch: { spamAnalyzed: true, spamAnalysisResult: analysis },
    });
}

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => { object[key] = original; });
}

async function callRoute(method, path, id, body = {}) {
    const isApiRoute = path !== '/tickets/:id';
    const router = require(isApiRoute ? '../routes/api' : '../routes/tickets');
    const { findRoute } = require('./helpers/routeStack');
    const route = isApiRoute
        ? findRoute(router, method, path)
        : router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]);
    assert.ok(route);
    const response = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; },
    };
    await route.route.stack.at(-1).handle({ params: { id: String(id) }, body,
        user: { id: 100, username: 'spam_fixture', displayName: 'Test Operator' } }, response);
    return response;
}

async function humanEvent(email, eventType, source, extra = {}) {
    return models.EmailProcessingEvent.create({ emailId: email.id, actorUserId: 100,
        eventType, eventAt: new Date(), metadata: { source, ...extra } });
}

async function processingStats(email, ticket) {
    await Promise.all([email.reload(), ticket.reload()]);
    return buildAgentProcessingStats({
        ticketRows: [{ ...ticket.toJSON(), emailStatus: email.status, handlingStatus: email.handlingStatus,
            isReplied: email.isReplied }],
        eventRows: await models.EmailProcessingEvent.findAll({ where: { emailId: email.id }, raw: true }),
        assignableUserIds: [100],
    });
}

if (enabled) {
    test.before(async () => {
        assert.equal(sequelize.config.host, '127.0.0.1');
        assert.match(sequelize.config.database, /^bot_notification_test_[a-f0-9]{8}$/);
        assert.equal(sequelize.config.database, process.env.BOT_NOTIFICATION_TEST_DATABASE);
        await sequelize.query('DROP SCHEMA public CASCADE');
        await sequelize.query('CREATE SCHEMA public');
        for (const name of ['User', 'MailAccount', 'Email', 'EmailTicket', 'EmailTicketAssignment', 'EmailProcessingEvent',
            'BotNotificationConfig', 'BotNotificationIngressFact', 'BotNotificationBatch', 'BotNotificationEvent']) {
            await models[name].sync();
        }
        await models.User.create({ id: 100, username: 'spam_fixture', displayName: 'Test Operator', password: 'fixture-only', role: 'superadmin' });
        await models.MailAccount.create({ id: 100, email: 'support@example.invalid', externalCode: 'FIXTURE',
            isActive: true, folders: ['INBOX', '垃圾邮件'] });
        await models.BotNotificationConfig.create({ id: 1, enabled: true, activationEpoch: '1', eligibleFromWindow: new Date(0) });
        imapSync.moveEmailOnServer = async () => {};
        imapSync.markAsReadOnServer = async () => {};
        imapSync.markAsUnreadOnServer = async () => {};
    });
    test.beforeEach(async () => {
        await sequelize.query('TRUNCATE "Emails" RESTART IDENTITY CASCADE');
        await models.BotNotificationConfig.update({ enabled: true }, { where: { id: 1 } });
    });
    test.after(async () => {
        await Promise.all([sequelize, models.sourceMutationSequelize, models.notificationLockSequelize,
            models.outboundSendLockSequelize].map(connection => connection.close()));
    });
}

integration('existing inbox notification cannot roll back a legitimate spam restore or duplicate delivery intent', async () => {
    const email = await createEmail();
    await sequelize.transaction(async transaction => {
        assert.equal((await ingress(email.id, transaction)).status, 'created');
        assert.equal((await eventService.recordInboxEntry({ emailId: email.id, accountId: 100,
            entryType: 'direct_inbox', transaction })).status, 'created');
    });
    const original = (await models.BotNotificationEvent.findOne()).toJSON();
    await email.update({ folder: '垃圾邮件', category: 'spam', handlingStatus: 'on_hold', status: 'resolved' });
    const ticket = await models.EmailTicket.create({ emailId: email.id, status: 'closed', category: 'spam',
        receivedAt: email.receivedAt, closedAt: new Date() });

    const result = await restore(email);
    assert.equal(result.restored, true);
    assert.equal(result.notificationResult.status, 'duplicate');
    const saved = await email.reload();
    assert.equal(saved.folder, 'INBOX');
    assert.equal(saved.spamAnalyzed, true);
    assert.deepEqual(saved.spamAnalysisResult, analysis);
    assert.equal(saved.status, 'pending');
    assert.equal(saved.category, null);
    await ticket.reload();
    assert.equal(ticket.status, 'open');
    assert.equal(ticket.category, null);
    assert.equal(await models.EmailProcessingEvent.count({ where: { emailId: email.id, eventType: 'restored_from_spam' } }), 1);
    assert.equal(await models.BotNotificationEvent.count(), 1);
    assert.deepEqual((await models.BotNotificationEvent.findOne()).toJSON(), original);
    assert.equal((await restore(email)).reason, 'not_in_spam');
    assert.equal(await models.EmailProcessingEvent.count(), 1);
});

integration('concurrent duplicate ingress facts preserve immutable eligibility and both parent commits', async () => {
    const email = await createEmail();
    const outcomes = await Promise.all(['live_new', 'historical'].map(notificationEligibility =>
        sequelize.transaction(async transaction => {
            const result = await ingress(email.id, transaction, { notificationEligibility });
            await createEmail({ subject: notificationEligibility }, transaction);
            return result.status;
        })));
    assert.deepEqual(outcomes.sort(), ['created', 'duplicate']);
    const original = (await models.BotNotificationIngressFact.findByPk(email.id)).toJSON();
    await sequelize.transaction(async transaction => {
        assert.equal((await ingress(email.id, transaction, { notificationEligibility: 'historical', source: 'cron' })).status, 'duplicate');
    });
    assert.deepEqual((await models.BotNotificationIngressFact.findByPk(email.id)).toJSON(), original);
    assert.equal(await models.Email.count(), 3);
});

integration('concurrent duplicate inbox events keep one immutable notification and both core writes', async () => {
    const email = await createEmail();
    await sequelize.transaction(transaction => ingress(email.id, transaction));
    const outcomes = await Promise.all(['direct_inbox', 'restored_from_spam'].map(entryType =>
        sequelize.transaction(async transaction => {
            const result = await eventService.recordInboxEntry({ emailId: email.id, accountId: 100, entryType, transaction });
            await createEmail({ subject: entryType }, transaction);
            return result.status;
        })));
    assert.deepEqual(outcomes.sort(), ['created', 'duplicate']);
    assert.equal(await models.BotNotificationEvent.count(), 1);
    assert.equal(await models.Email.count(), 3);
});

integration('a real notification constraint failure rolls back its savepoint while the restore commits', async () => {
    const email = await createEmail({ folder: '垃圾邮件' });
    await sequelize.transaction(transaction => ingress(email.id, transaction));
    await sequelize.query(`ALTER TABLE "BotNotificationEvents" ADD CONSTRAINT fixture_notification_failure
        CHECK ("entryType" <> 'restored_from_spam')`);
    try {
        const result = await restore(email);
        assert.equal(result.restored, true);
        assert.equal(result.notificationResult.status, 'persistence_failed');
        await email.reload();
        assert.equal(email.folder, 'INBOX');
        assert.equal(email.spamAnalyzed, true);
        assert.equal(await models.EmailProcessingEvent.count({ where: { emailId: email.id } }), 1);
        assert.equal(await models.BotNotificationEvent.count(), 0);
    } finally {
        await sequelize.query('ALTER TABLE "BotNotificationEvents" DROP CONSTRAINT fixture_notification_failure');
    }
});

integration('historical and disabled notifications stay excluded, and analyzed manual spam stays outside the scan', async () => {
    const historical = await createEmail({ folder: '垃圾邮件' });
    await sequelize.transaction(transaction => ingress(historical.id, transaction, { notificationEligibility: 'historical' }));
    assert.equal((await restore(historical)).notificationResult.status, 'historical');
    const disabled = await createEmail({ folder: '垃圾邮件' });
    await sequelize.transaction(transaction => ingress(disabled.id, transaction));
    await models.BotNotificationConfig.update({ enabled: false }, { where: { id: 1 } });
    assert.equal((await restore(disabled)).notificationResult.status, 'disabled');
    const manuallyHidden = await createEmail({ folder: '垃圾邮件', spamAnalyzed: true, spamAnalysisResult: analysis,
        category: 'spam', handlingStatus: 'on_hold', status: 'resolved' });
    assert.deepEqual(await selectPendingSpamEmails(100), []);
    await manuallyHidden.reload();
    assert.equal(manuallyHidden.folder, '垃圾邮件');
    assert.equal(manuallyHidden.category, 'spam');
    assert.equal(await models.BotNotificationEvent.count(), 0);
});

integration('real human close protects unanalyzed spam including unsubscribe and emails without tickets', async () => {
    for (const withTicket of [true, false]) {
        const email = await createEmail({ subject: 'Unsubscribe', folder: '垃圾邮件', spamAnalyzed: false });
        if (withTicket) await models.EmailTicket.create({ emailId: email.id, status: 'open', receivedAt: email.receivedAt });
        const response = await callRoute('post', '/emails/:id/close', email.id, { reason: 'no_reply', category: 'spam' });
        assert.equal(response.statusCode, 200);
        assert.equal(response.body.email.category, 'spam');
        assert.equal(response.body.email.status, 'resolved');
        assert.equal(await hasManualSpamDecision(email.id, undefined, sequelize), true);
        assert.equal((await restore(email)).reason, 'manual_spam');
        await email.reload();
        assert.equal(email.spamAnalyzed, false);
        assert.equal(email.folder, '垃圾邮件');
        assert.equal(email.spamAnalysisResult, null);
    }
    assert.deepEqual(await selectPendingSpamEmails(100), []);
    assert.equal(await getPendingSpamCount(), 0);
    const account = await models.MailAccount.findByPk(100);
    assert.deepEqual(await autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account), { moved: 0 });
    assert.equal(await models.BotNotificationEvent.count(), 0);
});

integration('system restoration and inferred backfills cannot cancel explicit human spam; AI spam remains eligible', async () => {
    const protectedEmail = await createEmail({ folder: '垃圾邮件' });
    await humanEvent(protectedEmail, 'marked_spam', 'close_api', { category: 'spam' });
    await models.EmailProcessingEvent.create({ emailId: protectedEmail.id, actorUserId: null,
        eventType: 'restored_from_spam', eventAt: new Date(), metadata: { source: 'spam_filter' } });
    await humanEvent(protectedEmail, 'handled_inferred', 'backfill_state_inference', { category: 'business', handlingStatus: 'replied_closed' });
    assert.equal((await restore(protectedEmail)).reason, 'manual_spam');
    const automaticEmail = await createEmail({ folder: '垃圾邮件' });
    await models.EmailProcessingEvent.create({ emailId: automaticEmail.id, actorUserId: null,
        eventType: 'marked_spam', eventAt: new Date(), metadata: { source: 'spam_filter' } });
    assert.equal((await restore(automaticEmail)).restored, true);
    assert.equal((await automaticEmail.reload()).folder, 'INBOX');
});

integration('classification returning after a real human close cannot overwrite that decision', async (t) => {
    const email = await createEmail({ folder: '垃圾邮件', subject: 'Refund question' });
    await models.EmailTicket.create({ emailId: email.id, status: 'open', receivedAt: email.receivedAt });
    let startAnalysis;
    const analysisStarted = new Promise(resolve => { startAnalysis = resolve; });
    let releaseAnalysis;
    const analysisReleased = new Promise(resolve => { releaseAnalysis = resolve; });
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: { id: 'synthetic', apiKey: 'fixture' }, model: 'synthetic' }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => {
        startAnalysis();
        await analysisReleased;
        return analysis;
    });
    const task = processAccountSpam(await models.MailAccount.findByPk(100));
    await analysisStarted;
    try {
        const response = await callRoute('post', '/emails/:id/close', email.id, { reason: 'no_reply', category: 'spam' });
        assert.equal(response.statusCode, 200);
    } finally {
        releaseAnalysis();
    }
    assert.deepEqual(await task, { analyzed: 0, moved: 0, deferred: 0 });
    await email.reload();
    assert.equal(email.category, 'spam');
    assert.equal(email.folder, '垃圾邮件');
    assert.equal(email.spamAnalyzed, false);
    assert.equal(await models.BotNotificationEvent.count(), 0);
});

for (const classification of [
    { isLegitimate: false, confidence: 0.99 },
    { isLegitimate: true, confidence: 0.5 },
]) {
    integration(`pending classification ${JSON.stringify(classification)} cannot persist after human spam close`, async (t) => {
        const email = await createEmail({ folder: '垃圾邮件', subject: 'Refund question' });
        let startAnalysis;
        const analysisStarted = new Promise(resolve => { startAnalysis = resolve; });
        let releaseAnalysis;
        const analysisReleased = new Promise(resolve => { releaseAnalysis = resolve; });
        mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: { id: 'synthetic', apiKey: 'fixture' }, model: 'synthetic' }]);
        mockMethod(t, workloadScheduler, 'runFeature', async () => {
            startAnalysis();
            await analysisReleased;
            return { ...analysis, ...classification };
        });
        const task = processAccountSpam(await models.MailAccount.findByPk(100));
        await analysisStarted;
        try {
            assert.equal((await callRoute('post', '/emails/:id/close', email.id,
                { reason: 'no_reply', category: 'spam' })).statusCode, 200);
        } finally {
            releaseAnalysis();
        }
        assert.deepEqual(await task, { analyzed: 0, moved: 0, deferred: 0 });
        await email.reload();
        assert.equal(email.spamAnalyzed, false);
        assert.equal(email.spamAnalysisResult, null);
        assert.equal(await models.EmailProcessingEvent.count({ where: { emailId: email.id } }), 1);
        assert.equal(await models.BotNotificationEvent.count(), 0);
    });
}

integration('already analyzed human unsubscribe spam stays protected from deterministic correction', async () => {
    const priorAnalysis = { isLegitimate: false, confidence: 0.99, model: 'synthetic-model' };
    const email = await createEmail({ folder: '垃圾邮件', subject: 'Unsubscribe',
        spamAnalyzed: true, spamAnalysisResult: priorAnalysis });
    await callRoute('post', '/emails/:id/close', email.id, { reason: 'no_reply', category: 'spam' });
    assert.deepEqual(await autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(await models.MailAccount.findByPk(100)), { moved: 0 });
    await email.reload();
    assert.equal(email.folder, '垃圾邮件');
    assert.deepEqual(email.spamAnalysisResult, priorAnalysis);
    assert.equal(await models.BotNotificationEvent.count(), 0);
});

integration('automatic restore waits for the actual close transaction and reads its committed human audit', async () => {
    const email = await createEmail({ folder: '垃圾邮件' });
    const ticket = await models.EmailTicket.create({ emailId: email.id, status: 'open', receivedAt: email.receivedAt });
    let reachedAudit;
    const auditReached = new Promise(resolve => { reachedAudit = resolve; });
    let allowAudit;
    const auditAllowed = new Promise(resolve => { allowAudit = resolve; });
    const hookName = `human-close-${randomUUID()}`;
    models.EmailProcessingEvent.addHook('beforeBulkCreate', hookName, async rows => {
        if (rows.some(row => row.metadata?.source === 'close_api')) {
            reachedAudit();
            await auditAllowed;
        }
    });
    const closing = callRoute('post', '/emails/:id/close', email.id, { reason: 'no_reply', category: 'spam' });
    let restoring;
    try {
        await auditReached;
        restoring = restore(email);
        let blocked = false;
        for (let attempt = 0; attempt < 50 && !blocked; attempt += 1) {
            const [rows] = await sequelize.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                AND wait_event_type = 'Lock' AND query LIKE '%"Emails"%' AND query LIKE '%FOR UPDATE%'`);
            blocked = rows.length > 0;
            if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(blocked, true, 'the restore must actually wait for the human Email lock');
    } finally {
        allowAudit();
        models.EmailProcessingEvent.removeHook('beforeBulkCreate', hookName);
    }
    assert.equal((await closing).statusCode, 200);
    assert.equal((await restoring).reason, 'manual_spam');
    await Promise.all([email.reload(), ticket.reload()]);
    assert.equal(email.folder, '垃圾邮件');
    assert.equal(email.spamAnalyzed, false);
    assert.equal(ticket.status, 'closed');
    assert.equal(ticket.category, 'spam');
    assert.equal(await models.BotNotificationEvent.count(), 0);
});

for (const mutation of [
    { name: 'close', source: 'close_api', method: 'post', path: '/emails/:id/close', body: { reason: 'no_reply', category: 'spam' } },
    { name: 'status sync', source: 'manual_status_sync', method: 'post', path: '/emails/:id/sync-to-tickets', body: { category: 'spam', status: 'on_hold' } },
    { name: 'email patch', source: 'manual_email_patch', method: 'patch', path: '/emails/:id', body: { category: 'spam', handlingStatus: 'on_hold' } },
    { name: 'ticket patch', source: 'ticket_patch', method: 'patch', path: '/tickets/:id', body: { category: 'spam', handlingStatus: 'on_hold', assignedTo: 100 } },
]) {
    integration(`real ${mutation.name} audit failure rolls back Email, ticket and assignment together`, async () => {
        const email = await createEmail();
        const ticket = await models.EmailTicket.create({ emailId: email.id, status: 'open', receivedAt: email.receivedAt });
        const beforeEmail = email.toJSON();
        const beforeTicket = ticket.toJSON();
        await sequelize.query(`ALTER TABLE "EmailProcessingEvents" ADD CONSTRAINT fixture_human_audit_failure
            CHECK (metadata->>'source' <> '${mutation.source}')`);
        try {
            const response = await callRoute(mutation.method, mutation.path,
                mutation.path === '/tickets/:id' ? ticket.id : email.id, mutation.body);
            assert.equal(response.statusCode, 500);
            assert.deepEqual((await email.reload()).toJSON(), beforeEmail);
            assert.deepEqual((await ticket.reload()).toJSON(), beforeTicket);
            assert.equal(await models.EmailTicketAssignment.count(), 0);
            assert.equal(await models.EmailProcessingEvent.count(), 0);
        } finally {
            await sequelize.query('ALTER TABLE "EmailProcessingEvents" DROP CONSTRAINT fixture_human_audit_failure');
        }
    });
}

for (const path of ['/emails/:id', '/tickets/:id']) {
    integration(`real ${path} category-only release preserves replied state, closed ticket and handled statistics`, async () => {
        const email = await createEmail({ folder: '垃圾邮件' });
        const ticket = await models.EmailTicket.create({ emailId: email.id, status: 'open', receivedAt: email.receivedAt });
        assert.equal((await callRoute('post', '/emails/:id/close', email.id, { reason: 'no_reply', category: 'spam' })).statusCode, 200);
        const before = await processingStats(email, ticket);
        const originalAssignedAt = ticket.assignedAt;
        const originalClosedAt = ticket.closedAt;
        const response = await callRoute('patch', path, path === '/tickets/:id' ? ticket.id : email.id, { category: 'business' });
        assert.equal(response.statusCode, 200);
        const after = await processingStats(email, ticket);
        assert.equal(email.isReplied, true);
        assert.equal(email.status, 'resolved');
        assert.equal(ticket.status, 'closed');
        assert.deepEqual(ticket.assignedAt, originalAssignedAt);
        assert.deepEqual(ticket.closedAt, originalClosedAt);
        assert.deepEqual(after.handledTicketCountByUserId, before.handledTicketCountByUserId);
        assert.deepEqual(after.latestAssignedAtByTicketId, before.latestAssignedAtByTicketId);
        assert.equal(await hasManualSpamDecision(email.id, undefined, sequelize), false);
        assert.equal((await selectPendingSpamEmails(100)).length, 1);
    });
}

integration('terminal business category status sync keeps handled statistics and ordinary category edit adds no reset', async () => {
    const email = await createEmail();
    const ticket = await models.EmailTicket.create({ emailId: email.id, status: 'open', assignedTo: 100,
        assignedAt: new Date(), receivedAt: email.receivedAt });
    const response = await callRoute('post', '/emails/:id/sync-to-tickets', email.id, { category: 'business', status: 'replied_closed' });
    assert.equal(response.statusCode, 200);
    const before = await processingStats(email, ticket);
    assert.deepEqual(before.handledTicketCountByUserId, { 100: 1 });
    assert.equal((await models.EmailProcessingEvent.findOne()).eventType, 'handled_inferred');
    assert.equal((await callRoute('patch', '/emails/:id', email.id, { category: 'other_business' })).statusCode, 200);
    const after = await processingStats(email, ticket);
    assert.equal(email.isReplied, true);
    assert.deepEqual(after.handledTicketCountByUserId, before.handledTicketCountByUserId);
    assert.equal(await models.EmailProcessingEvent.count(), 1);
});

integration('explicit human folder restoration and ticket reopen cancel earlier spam authority', async () => {
    const email = await createEmail({ folder: '垃圾邮件' });
    const ticket = await models.EmailTicket.create({ emailId: email.id, status: 'open', receivedAt: email.receivedAt });
    await callRoute('post', '/emails/:id/close', email.id, { reason: 'no_reply', category: 'spam' });
    assert.equal((await callRoute('patch', '/emails/:id', email.id, { folder: 'INBOX' })).statusCode, 200);
    assert.equal(await hasManualSpamDecision(email.id, undefined, sequelize), false);
    assert.equal((await callRoute('patch', '/emails/:id', email.id, { folder: '垃圾邮件' })).statusCode, 200);
    assert.equal(await hasManualSpamDecision(email.id, undefined, sequelize), true);
    assert.equal((await callRoute('patch', '/tickets/:id', ticket.id, { status: 'open' })).statusCode, 200);
    assert.equal(await hasManualSpamDecision(email.id, undefined, sequelize), false);
    assert.equal((await restore(email)).restored, true);
});
