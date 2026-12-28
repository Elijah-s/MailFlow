const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const router = require('../routes/tickets');
const { findRoute: findRouteLayer } = require('./helpers/routeStack');
const { Email, EmailTicket, MailAccount, EmailProcessingEvent, SenderNote, sequelize } = require('../models');

function findRoute(method, path) {
    const layer = findRouteLayer(router, method, path);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack.at(-1).handle;
}

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

test('GET /tickets excludes removed-account tickets at the backend query boundary', async (t) => {
    const handler = findRoute('get', '/tickets');
    let ticketQuery = null;

    mockMethod(t, EmailTicket, 'findAndCountAll', async (options) => {
        ticketQuery = options;
        return { count: 0, rows: [] };
    });
    mockMethod(t, Email, 'findAll', async () => []);

    const res = createResponse();
    await handler({ query: {}, user: { id: 1 } }, res);

    assert.equal(res.statusCode, 200);
    const emailInclude = ticketQuery.include.find(include => include.as === 'email');
    assert.ok(emailInclude.required);
    assert.ok(Object.getOwnPropertySymbols(emailInclude.where).includes(Op.and));
});

test('GET /tickets rejects direct removed accountId scope with ACCOUNT_REMOVED', async (t) => {
    const handler = findRoute('get', '/tickets');
    let queriedTickets = false;

    mockMethod(t, MailAccount, 'findByPk', async () => ({
        id: 7,
        removedAt: new Date('2026-07-25T00:00:00.000Z'),
    }));
    mockMethod(t, EmailTicket, 'findAndCountAll', async () => {
        queriedTickets = true;
        return { count: 0, rows: [] };
    });

    const res = createResponse();
    await handler({ query: { accountId: '7' }, user: { id: 1 } }, res);

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
    assert.equal(queriedTickets, false);
});

test('GET /tickets/:id returns ACCOUNT_REMOVED for direct ticket id bypasses', async (t) => {
    const handler = findRoute('get', '/tickets/:id');
    let calls = 0;

    mockMethod(t, EmailTicket, 'findByPk', async () => {
        calls += 1;
        if (calls === 1) return null;
        return {
            id: 9,
            email: {
                id: 19,
                MailAccount: {
                    id: 7,
                    removedAt: new Date('2026-07-25T00:00:00.000Z'),
                },
            },
        };
    });

    const res = createResponse();
    await handler({ params: { id: '9' }, query: {}, user: { id: 1 } }, res);

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
});

test('POST /tickets rejects removed-account email ids without deleting history', async (t) => {
    const handler = findRoute('post', '/tickets');
    let emailFindByPkCalls = 0;
    let created = false;

    mockMethod(t, Email, 'findByPk', async () => {
        emailFindByPkCalls += 1;
        if (emailFindByPkCalls === 1) return null;
        return {
            id: 19,
            MailAccount: {
                id: 7,
                removedAt: new Date('2026-07-25T00:00:00.000Z'),
            },
        };
    });
    mockMethod(t, EmailTicket, 'create', async () => {
        created = true;
        return { id: 9 };
    });

    const res = createResponse();
    await handler({ body: { emailId: 19 }, user: { id: 1 } }, res);

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
    assert.equal(created, false);
});

test('ticket notes combine both sources, batch by account/address and negate the exact predicate', async t => {
    const options = [];
    const emails = [
        { accountId: 1, from: 'Client <A@example.com>', notes: '本封', hasNotes: true },
        { accountId: 1, from: 'a@example.com', hasNotes: true },
        { accountId: 2, from: 'a@example.com', notes: '  ', hasNotes: false },
    ];
    t.mock.method(EmailTicket, 'findAndCountAll', async query => {
        options.push(query);
        return { count: 3, rows: emails.map((email, id) => ({ toJSON: () => ({ id: id + 1, email: { ...email, id: id + 1 } }) })) };
    });
    t.mock.method(Email, 'findAll', async () => []);
    t.mock.method(EmailProcessingEvent, 'findAll', async () => []);
    const lookup = t.mock.method(SenderNote, 'findAll', async () => [
        { accountId: 1, normalizedSenderEmail: 'a@example.com', note: ' 客户 ' },
        { accountId: 2, normalizedSenderEmail: 'a@example.com', note: '  ' },
    ]);
    for (const hasNotes of ['yes', 'no']) {
        const res = createResponse();
        await findRoute('get', '/tickets')({ query: { hasNotes, content: '$1' } }, res);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body.tickets.map(row => row.email.senderNotePreview), ['客户', '客户', null]);
        assert.equal(res.body.tickets[0].email.notes, '本封');
        assert.equal(res.body.tickets[0].email.hasNotes, true);
    }
    assert.equal(lookup.mock.callCount(), 2);
    assert.equal(lookup.mock.calls[0].arguments[0].where[Op.or].length, 2);
    const sql = options[0].include[0].attributes.at(-1)[0].val;
    assert.match(sql, /btrim\("email"\."notes"\) <> ''/);
    assert.match(sql, /sn\."accountId" = "email"\."accountId"/);
    assert.doesNotMatch(sql, /"Email"/);
    assert.equal(options[0].where[Op.and][1].val, sql);
    assert.equal(options[1].where[Op.and][1].val, 'NOT ' + sql);
});

test('ticket count and row SQL uses complete predicates for individual and combined filters', async t => {
    const filters = {
        status: ['open', /"EmailTicket"\."status" = \$status/],
        category: ['billing', /"EmailTicket"\."category" = \$category/],
        handlingStatus: ['on_hold', /"email"\."handlingStatus" = \$handlingStatus/],
        from: ['sender', /"email"\."from" LIKE \$fromPattern/],
        content: ['invoice', /"email"\."body" ILIKE \$contentPattern OR "email"\."preview" ILIKE \$contentPattern/],
        hasNotes: ['yes', /"email"\."notes" IS NOT NULL.*FROM "SenderNotes" AS sn/s],
        assignedTo: ['17', /"EmailTicket"\."assignedTo" = 17.*reply\."sentBy" = \$ticketActor.*event\."actorUserId" = \$ticketActor/s],
    };
    const statements = [];
    t.mock.method(sequelize, 'transaction', async run => run({}));
    t.mock.method(sequelize, 'query', async sql => {
        if (sql.startsWith('SELECT')) statements.push(sql);
        return /count\(/i.test(sql) ? { count: 0 } : [];
    });
    const keys = Object.keys(filters);
    for (const fields of [...keys.map(key => [key]), keys]) {
        statements.length = 0;
        const query = Object.fromEntries(fields.map(key => [key, filters[key][0]]));
        const res = createResponse();
        await findRoute('get', '/tickets')({ query }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(statements.length, 2);
        for (const sql of statements) {
            for (const field of fields) assert.match(sql, filters[field][1]);
            assert.doesNotMatch(sql, /\b(?:WHERE|AND|OR)\s+\(*\$/);
        }
    }
});

test('tickets filter assignments, replies and handling events in SQL with stable dates and no ID prefetch', async t => {
    const transaction = {};
    t.mock.method(sequelize, 'transaction', async run => run(transaction));
    const local = t.mock.method(sequelize, 'query', async () => []);
    const tickets = t.mock.method(EmailTicket, 'findAndCountAll', async () => ({ count: 0, rows: [] }));
    for (const model of [Email, EmailProcessingEvent, SenderNote]) t.mock.method(model, 'findAll', () => assert.fail());
    const run = async query => {
        const res = createResponse();
        await findRoute('get', '/tickets')({ query }, res);
        return res.statusCode;
    };
    assert.equal(await run({ assignedTo: '17', startDate: '2026-03-08', endDate: '2026-03-08', page: '2' }), 200);
    const { where, bind, order, offset } = tickets.mock.calls[0].arguments[0];
    assert.equal(tickets.mock.calls[0].arguments[0].transaction, transaction);
    assert.deepEqual(local.mock.calls[0].arguments, ['SET LOCAL jit = off', { transaction }]);
    assert.equal(offset, 15);
    assert.deepEqual(order, [['receivedAt', 'DESC NULLS LAST'], ['id', 'DESC']]);
    assert.equal(where.receivedAt[Op.gte].toISOString(), '2026-03-07T16:00:00.000Z');
    assert.equal(where.receivedAt[Op.lt].toISOString(), '2026-03-08T16:00:00.000Z');
    const [direct, reply, event] = where[Op.or];
    assert.deepEqual(direct, { assignedTo: 17 });
    assert.match(reply.val, /EXISTS .*"removedAt" IS NULL.*"replyTo" = "EmailTicket"\."emailId".*'outgoing'.*"sentBy" = \$ticketActor/s);
    assert.match(event.val, /EXISTS .*"ticketId" = "EmailTicket"\."id".*"actorUserId" = \$ticketActor.*ANY\(\$handlingEvents/s);
    assert.equal(bind.ticketActor, 17);
    assert.deepEqual(bind.handlingEvents, [...require('../utils/processingEvents').HANDLING_EVENT_TYPES]);
    assert.equal(await run({ endDate: '2026-01-01T00:00:00Z' }), 200);
    assert.equal(tickets.mock.calls[1].arguments[0].where.receivedAt[Op.lte].toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal(await run({ assignedTo: '1 OR 1=1' }), 400);
    assert.equal(await run({ startDate: '2026-02-30' }), 400);
    assert.equal(tickets.mock.callCount(), 2);
});
