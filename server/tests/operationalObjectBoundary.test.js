const test = require('node:test');
const assert = require('node:assert/strict');
const { findRoute } = require('./helpers/routeStack');

function installModule(pathname, exports) {
    const previous = require.cache[pathname];
    require.cache[pathname] = { id: pathname, filename: pathname, loaded: true, exports };
    return () => {
        if (previous) require.cache[pathname] = previous;
        else delete require.cache[pathname];
    };
}

function fixture(t) {
    const state = {
        account: { id: 99, removedAt: null, email: 'mailbox@example.test' },
        email: { id: 19, accountId: 99, body: 'Customer message', isRead: true, attachments: [] },
        ticket: { id: 9, emailId: 19 },
    };
    const calls = { emails: [], accounts: [], tickets: [], sends: [] };
    const models = {
        MailAccount: { findByPk: async (...args) => {
            calls.accounts.push(args);
            return state.account;
        } },
        Email: { findByPk: async (...args) => {
            calls.emails.push(args);
            if (!state.email) return null;
            const operationalJoin = args[1]?.include?.some(include => include.model === models.MailAccount
                && include.required && include.where?.removedAt === null);
            if (operationalJoin && (!state.account || state.account.removedAt)) return null;
            return { ...state.email, MailAccount: state.account };
        } },
        EmailTicket: { findByPk: async (...args) => {
            calls.tickets.push(args);
            if (!state.ticket) return null;
            const operationalJoin = args[1]?.include?.some(include => include.as === 'email' && include.required);
            if (operationalJoin && (!state.account || state.account.removedAt)) return null;
            return { ...state.ticket, email: state.email && { ...state.email, MailAccount: state.account } };
        } },
        User: {}, EmailTicketAssignment: {}, EmailProcessingEvent: {},
        sequelize: { literal: sql => ({ sql }) },
    };
    class OutboundSendError extends Error {}
    class AttachmentValidationError extends Error {}
    const stubs = [
        ['../models', models],
        ['../middleware/auth', { authMiddleware: (req, res, next) => next() }],
        ['../services/imapSync', {}],
        ['../utils/processingEvents', { HANDLING_EVENT_TYPES: new Set(), PROCESSING_EVENT_TYPES: {} }],
        ['../utils/manualSpamDecision', {}],
        ['../services/emailThreadService', {}],
        ['../services/remoteImageProxy', {}],
        ['../services/scopedAccessTokens', {}],
        ['../services/senderNoteService', {}],
        ['../services/replyService', { sendReplyAndPersist: async args => {
            calls.sends.push(args);
            return { sendResult: { messageId: 'stub-message' }, sentEmail: { id: 77 } };
        } }],
        ['../services/outboundSendService', { OutboundSendError }],
        ['../services/replyAttachmentService', { AttachmentValidationError }],
        ['../services/replySuggestions/outcome', { createOutcomeService: () => ({
            validateForReply: async () => null,
            recordReply: async () => {},
        }) }],
    ];
    const restores = stubs.map(([name, exports]) => installModule(require.resolve(name), exports));
    const freshModules = [
        '../services/mailAccountLifecycleService', '../services/emailSearchQueryService',
        '../services/emailDetailAndSyncService', '../routes/api/shared', '../routes/tickets/shared',
        '../routes/api/emails', '../routes/api/emailsActions', '../routes/tickets/ticketRoutes',
        '../routes/tickets/ticketUpdates', '../routes/api/outbound',
    ];
    for (const name of freshModules) {
        const pathname = require.resolve(name);
        const previous = require.cache[pathname];
        delete require.cache[pathname];
        restores.push(() => {
            if (previous) require.cache[pathname] = previous;
            else delete require.cache[pathname];
        });
    }
    t.after(() => restores.reverse().forEach(restore => restore()));
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'log', () => {});

    return {
        state, calls, models,
        lifecycle: require('../services/mailAccountLifecycleService'),
        emailGuards: require('../routes/api/shared'),
        ticketHelpers: require('../routes/tickets/shared'),
        emails: require('../routes/api/emails'),
        emailsActions: require('../routes/api/emailsActions'),
        tickets: require('../routes/tickets/ticketRoutes'),
        ticketUpdates: require('../routes/tickets/ticketUpdates'),
        outbound: require('../routes/api/outbound'),
    };
}

function user(keys = []) {
    return { id: 7, role: 'agent', authorization: {
        state: 'ready', isRoot: false, group: { id: '10', kind: 'customer_service' },
        additionalGroups: [], effectivePermissionKeys: keys,
    } };
}

async function runRoute(router, method, path, { keys = [], id = '19', body = {} } = {}) {
    const layer = findRoute(router, method, path);
    assert.ok(layer, `${method.toUpperCase()} ${path}`);
    const req = { user: user(keys), params: { id }, query: {}, headers: {}, body };
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; },
    };
    async function invoke(index) {
        const handler = layer.route.stack[index]?.handle;
        if (!handler) return;
        let nextWork;
        await handler(req, res, error => {
            if (error) throw error;
            nextWork = invoke(index + 1);
            return nextWork;
        });
        await nextWork;
    }
    await invoke(0);
    return res;
}

test('email and ticket reads reject users without email:view before loading objects', async (t) => {
    const f = fixture(t);
    for (const [surface, path, id] of [
        ['emails', '/emails', '19'],
        ['emails', '/emails/search', '19'],
        ['emails', '/emails/my-tasks', '19'],
        ['emails', '/emails/my-processed', '19'],
        ['emails', '/emails/:id', '19'],
        ['emails', '/emails/:id/thread', '19'],
        ['emails', '/emails/:id/same-sender', '19'],
        ['emails', '/emails/:id/sender-note', '19'],
        ['tickets', '/tickets', '9'],
        ['tickets', '/emails/:emailId/tickets', '9'],
        ['tickets', '/tickets/:id', '9'],
    ]) {
        const response = await runRoute(f[surface], 'get', path, { id });
        assert.equal(response.statusCode, 403, `${path} must require email:view`);
        assert.equal(response.body.code, 'AUTH_PERMISSION_DENIED');
    }
    assert.deepEqual(f.calls.emails, []);
    assert.deepEqual(f.calls.tickets, []);
});

test('generic assignment PATCH requires email:assign before any update', async (t) => {
    const f = fixture(t);
    const keys = ['email:view', 'email:write'];
    for (const assignedTo of [8, null]) {
        const email = await runRoute(f.emailsActions, 'patch', '/emails/:id', {
            keys, body: { assignedTo },
        });
        const ticket = await runRoute(f.ticketUpdates, 'patch', '/tickets/:id', {
            keys, id: '9', body: { assignedTo },
        });

        assert.equal(email.statusCode, 403);
        assert.equal(email.body.code, 'AUTH_PERMISSION_DENIED');
        assert.equal(ticket.statusCode, 403);
        assert.equal(ticket.body.code, 'AUTH_PERMISSION_DENIED');
        assert.deepEqual(f.calls.emails, []);
        assert.deepEqual(f.calls.tickets, []);
    }
});

test('global email:view currently reads another operational mailbox but cannot reply without email:write', async (t) => {
    const f = fixture(t);
    const keys = ['email:view'];
    const email = await runRoute(f.emails, 'get', '/emails/:id', { keys });
    const ticket = await runRoute(f.tickets, 'get', '/tickets/:id', { keys, id: '9' });
    const reply = await runRoute(f.outbound, 'post', '/emails/:id/reply', { keys, body: { content: 'Reply' } });

    assert.equal(email.body.accountId, 99);
    assert.equal(ticket.body.email.accountId, 99);
    assert.equal(reply.statusCode, 403);
    assert.equal(reply.body.code, 'AUTH_PERMISSION_DENIED');
    assert.deepEqual(f.calls.sends, []);
    assert.deepEqual(f.calls.accounts, []);
});

test('global email:write currently replies through the target operational mailbox without a mailbox grant', async (t) => {
    const f = fixture(t);
    const reply = await runRoute(f.outbound, 'post', '/emails/:id/reply', {
        keys: ['email:view', 'email:write'], body: { content: 'Reply' },
    });

    assert.equal(reply.statusCode, 200);
    assert.equal(reply.body.success, true);
    assert.equal(f.calls.sends.length, 1);
    assert.equal(f.calls.sends[0].account.id, 99);
    assert.equal(f.calls.sends[0].actorUserId, 7);
});

test('removed mailbox blocks email read, ticket read and reply before outbound work', async (t) => {
    const f = fixture(t);
    f.state.account.removedAt = new Date('2026-10-20T00:00:00Z');
    const keys = ['email:view', 'email:write'];
    const email = await runRoute(f.emails, 'get', '/emails/:id', { keys });
    const ticket = await runRoute(f.tickets, 'get', '/tickets/:id', { keys, id: '9' });
    const reply = await runRoute(f.outbound, 'post', '/emails/:id/reply', { keys, body: { content: 'Reply' } });

    assert.equal(email.statusCode, 404);
    assert.equal(email.body.code, 'ACCOUNT_NOT_FOUND');
    for (const response of [ticket, reply]) {
        assert.equal(response.statusCode, 409);
        assert.equal(response.body.code, 'ACCOUNT_REMOVED');
    }
    assert.deepEqual(f.calls.sends, []);
});

test('missing email, ticket and mailbox return 404 without sending', async (t) => {
    for (const missing of ['email', 'ticket', 'account']) {
        await t.test(missing, async (t) => {
            const f = fixture(t);
            f.state[missing] = null;
            const keys = ['email:view', 'email:write'];
            const response = missing === 'ticket'
                ? await runRoute(f.tickets, 'get', '/tickets/:id', { keys, id: '9' })
                : await runRoute(f.outbound, 'post', '/emails/:id/reply', { keys, body: { content: 'Reply' } });
            assert.equal(response.statusCode, 404);
            assert.deepEqual(f.calls.sends, []);
            if (missing === 'email') assert.deepEqual(f.calls.accounts, []);
        });
    }
});

test('email and ticket lookup errors fail closed through actual route stacks', async (t) => {
    for (const [surface, model, path, id] of [
        ['emails', 'Email', '/emails/:id', '19'],
        ['tickets', 'EmailTicket', '/tickets/:id', '9'],
        ['outbound', 'MailAccount', '/emails/:id/reply', '19'],
    ]) {
        await t.test(surface, async (t) => {
            const f = fixture(t);
            f.models[model].findByPk = async () => { throw new Error('lookup unavailable'); };
            const response = await runRoute(f[surface], surface === 'outbound' ? 'post' : 'get', path,
                { id, keys: ['email:view', 'email:write'], body: { content: 'Reply' } });
            assert.equal(response.statusCode, 500);
            assert.deepEqual(f.calls.sends, []);
        });
    }
});

test('operational email lookup retains caller transaction and required mailbox removal filter', async (t) => {
    const f = fixture(t);
    const transaction = { id: 'object-transaction' };
    const existingInclude = { association: 'assignee', required: false };
    await f.lifecycle.findOperationalEmailByPk(19, { transaction, attributes: ['id'], include: [existingInclude] });
    const options = f.calls.emails[0][1];

    assert.equal(options.transaction, transaction);
    assert.deepEqual(options.attributes, ['id']);
    assert.equal(options.include[0], existingInclude);
    assert.deepEqual(options.include[1], { model: f.models.MailAccount, where: { removedAt: null }, required: true });
});

test('invalid ticket and email IDs stop before object queries', async (t) => {
    const f = fixture(t);
    for (const value of ['0', '-1', '1.5', 'invalid']) {
        await assert.rejects(f.ticketHelpers.findTicketWithOperationalEmail(value), error => error.status === 400);
        await assert.rejects(f.ticketHelpers.assertEmailOperational(value), error => error.status === 400);
        await assert.rejects(f.ticketHelpers.resolveOperationalAccountId(value), error => error.status === 400);
    }
    assert.deepEqual(f.calls.emails, []);
    assert.deepEqual(f.calls.tickets, []);
    assert.deepEqual(f.calls.accounts, []);
});
