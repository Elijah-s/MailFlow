const test = require('node:test');
const assert = require('node:assert/strict');
const { DataTypes, Op, Sequelize } = require('sequelize');

const models = require('../models');
const apiRoutes = require('../routes/api');
const { findRoute } = require('./helpers/routeStack');
const {
    ADDRESS_EXPRESSION_SQL,
    ADDRESS_PATTERN_BIND_SQL,
    KEYWORD_SEARCH_FIELDS,
    SEARCH_MODES,
    SEARCH_SUMMARY_FIELDS,
    buildGeneralSearchCondition,
    buildHasNotesAttribute,
    buildSearchMetric,
    buildSearchSummaryAttributes,
    escapeLikeLiteral,
    formatSearchMetric,
    parseSearchMode,
} = require('../services/emailSearchService');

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

function getSearchRoute() {
    const layer = findRoute(apiRoutes, 'get', '/emails/search');
    assert.ok(layer, 'GET /emails/search should be registered');
    return layer.route.stack;
}

async function callSearchHandler(query, findAndCountAll) {
    const stack = getSearchRoute();
    const handler = stack.at(-1).handle;
    const originalEmailFind = models.Email.findAndCountAll;
    const originalSenderNoteFind = models.SenderNote.findAll;
    models.Email.findAndCountAll = findAndCountAll;
    models.SenderNote.findAll = () => assert.fail('must not prefetch sender notes');
    const response = createResponse();

    try {
        await handler({ query, user: { id: 17 } }, response);
    } finally {
        models.Email.findAndCountAll = originalEmailFind;
        models.SenderNote.findAll = originalSenderNoteFind;
    }

    return { response, stack };
}

async function captureConsole(method, callback) {
    const original = console[method];
    const calls = [];
    console[method] = (...args) => calls.push(args);
    try {
        return { result: await callback(), calls };
    } finally {
        console[method] = original;
    }
}

function getAttributeAliasMap(attributes) {
    return new Map(attributes
        .filter(attribute => Array.isArray(attribute))
        .map(([expression, alias]) => [alias, expression.val]));
}

test('search mode defaults only when missing and rejects unknown values', () => {
    assert.equal(parseSearchMode(), SEARCH_MODES.KEYWORD);
    assert.equal(parseSearchMode(null), SEARCH_MODES.KEYWORD);
    assert.equal(parseSearchMode('keyword'), SEARCH_MODES.KEYWORD);
    assert.equal(parseSearchMode('address'), SEARCH_MODES.ADDRESS);
    assert.throws(() => parseSearchMode(''), /Unsupported email search mode/);
    assert.throws(() => parseSearchMode('automatic'), /Unsupported email search mode/);
});

test('address LIKE escaping treats wildcard characters as literal text', () => {
    assert.equal(escapeLikeLiteral('a%b_c\\d'), 'a\\%b\\_c\\\\d');

    const built = buildGeneralSearchCondition('  A%_\\@Example.COM  ', {
        mode: SEARCH_MODES.ADDRESS,
        sequelize: models.sequelize,
        operators: Op,
    });
    assert.equal(built.bind.emailAddressPattern, '%a\\%\\_\\\\@example.com%');
    assert.ok(built.condition.id[Op.in].val.includes(ADDRESS_EXPRESSION_SQL + ' LIKE ' + ADDRESS_PATTERN_BIND_SQL));
    assert.equal(built.bind.senderNotePattern, '%A\\%\\_\\\\@Example.COM%');
});

test('keyword mode preserves the exact nine-field search contract including notes', () => {
    const sentinel = 'notes-only@example.test';
    const built = buildGeneralSearchCondition(sentinel, {
        mode: SEARCH_MODES.KEYWORD,
        sequelize: models.sequelize,
        operators: Op,
    });
    const clauses = built.condition[Op.or];

    assert.deepEqual(clauses.slice(0, 9).map(clause => Object.keys(clause)[0]), KEYWORD_SEARCH_FIELDS);
    assert.equal(clauses.length, 10);
    assert.equal(clauses[8].notes[Op.iLike].val, '$emailKeywordPattern');
    assert.deepEqual(built.bind, { emailKeywordPattern: '%' + sentinel + '%', senderNotePattern: '%' + sentinel + '%' });
});

test('address mode uses only the four static address columns and allows short fragments', () => {
    const built = buildGeneralSearchCondition('Ab', {
        mode: SEARCH_MODES.ADDRESS,
        sequelize: models.sequelize,
        operators: Op,
    });

    for (const field of ['from', 'to', 'cc', 'bcc']) {
        assert.match(ADDRESS_EXPRESSION_SQL, new RegExp(`"Email"\\."${field}"`));
    }
    for (const field of ['subject', 'body', 'preview', 'notes', 'fromName']) {
        assert.doesNotMatch(ADDRESS_EXPRESSION_SQL, new RegExp(`"${field}"`));
    }
    assert.deepEqual(built.bind, { emailAddressPattern: '%ab%', senderNotePattern: '%Ab%' });
});

test('search projection contains only row fields and exact boolean aliases', () => {
    const attributes = buildSearchSummaryAttributes(models.sequelize);
    const selectedFields = attributes.filter(attribute => typeof attribute === 'string');
    const aliases = getAttributeAliasMap(attributes);

    assert.deepEqual(selectedFields, SEARCH_SUMMARY_FIELDS);
    for (const forbidden of ['body', 'htmlBody', 'attachments', 'notes', 'disputeInfo', 'preview', 'cc', 'bcc']) {
        assert.equal(selectedFields.includes(forbidden), false);
    }
    assert.match(aliases.get('hasNotes'), /"Email"\."notes" IS NOT NULL/);
    assert.match(aliases.get('hasNotes'), /btrim\("Email"\."notes"\) <> ''/);
    assert.match(aliases.get('hasDispute'), /COALESCE/);
    assert.match(aliases.get('hasDispute'), /->> 'hasDispute'\) = 'true'/);
    assert.match(aliases.get('hasDispute'), /FALSE/);
});

test('search route keeps auth, defaults keyword mode, filters, pagination, and summary response', async () => {
    let capturedOptions;
    const summary = {
        id: 9,
        accountId: 3,
        folder: 'INBOX',
        from: 'sender@example.test',
        fromName: 'Sender',
        subject: 'Subject',
        receivedAt: '2026-07-17T00:00:00.000Z',
        isRead: false,
        hasAttachment: true,
        handlingStatus: 'on_hold',
        isReplied: false,
        isForwarded: false,
        assignedTo: 7,
        hasNotes: true,
        hasDispute: false,
    };
    const { result: routeResult, calls } = await captureConsole('info', () => callSearchHandler({
        q: 'notes-only@example.test',
        subject: 'Subject',
        from: 'sender',
        to: 'recipient',
        hasAttachment: 'true',
        isRead: 'false',
        folder: 'INBOX',
        accountId: '3',
        limit: '25',
        offset: '5',
        assignedTo: '7',
        isReplied: 'false',
        handlingStatus: 'on_hold',
    }, async options => {
        capturedOptions = options;
        return { count: 1, rows: [summary] };
    }));

    assert.equal(routeResult.stack[0].handle.name, 'authMiddleware');
    assert.equal(routeResult.response.statusCode, 200);
    assert.equal(routeResult.response.body.query.mode, 'keyword');
    assert.deepEqual(routeResult.response.body.results, [summary]);
    assert.equal(routeResult.response.body.limit, 25);
    assert.equal(routeResult.response.body.offset, 5);
    const operationalConditions = capturedOptions.where[Op.and];
    const filterWhere = operationalConditions[0];
    assert.equal(filterWhere.accountId, 3);
    assert.equal(capturedOptions.bind.folderFilter, 'INBOX');
    assert.equal(filterWhere.hasAttachment, true);
    assert.equal(filterWhere.isRead, false);
    assert.equal(filterWhere.assignedTo, 7);
    assert.equal(capturedOptions.bind.statusFilter, 'on_hold');
    const operationalLiteral = operationalConditions[1].accountId[Op.in];
    assert.match(String(operationalLiteral.val), /"MailAccounts".*"removedAt" IS NULL/);
    assert.equal(capturedOptions.bind.senderNotePattern, '%notes-only@example.test%');
    assert.deepEqual(capturedOptions.order, [['receivedAt', 'DESC'], ['id', 'DESC']]);
    assert.deepEqual(
        capturedOptions.attributes.filter(attribute => typeof attribute === 'string'),
        SEARCH_SUMMARY_FIELDS
    );
    assert.equal(Object.hasOwn(summary, 'body'), false);
    assert.equal(Object.hasOwn(summary, 'notes'), false);
    assert.equal(Object.hasOwn(summary, 'disputeInfo'), false);
    assert.match(calls[0][0], /^event=email_search mode=keyword status=ok durationMs=\d+ count=1 returned=1$/);
    assert.doesNotMatch(calls[0][0], /notes-only|example\.test/);
});

test('address route forwards only a named escaped bind and rejects an unknown mode with 400', async () => {
    let capturedOptions;
    const sentinel = 'Sensitive.User+tag@Example.TEST';
    const { result: addressResult, calls } = await captureConsole('info', () => callSearchHandler({
        q: `  ${sentinel}  `,
        mode: 'address',
    }, async options => {
        capturedOptions = options;
        return { count: 0, rows: [] };
    }));

    assert.equal(addressResult.response.statusCode, 200);
    assert.deepEqual(capturedOptions.bind, {
        emailAddressPattern: '%' + sentinel.toLowerCase() + '%', senderNotePattern: '%' + sentinel + '%',
    });
    const operationalConditions = capturedOptions.where[Op.and];
    const addressCondition = operationalConditions[0][Op.and][0];
    assert.ok(addressCondition.id[Op.in].val.includes(ADDRESS_EXPRESSION_SQL));
    const operationalLiteral = operationalConditions[1].accountId[Op.in];
    assert.match(String(operationalLiteral.val), /"MailAccounts".*"removedAt" IS NULL/);
    assert.doesNotMatch(addressCondition.id[Op.in].val, /Sensitive|Example\.TEST/);
    assert.doesNotMatch(calls[0][0], /Sensitive|Example\.TEST/);

    let modelCalled = false;
    const unknown = await callSearchHandler({ q: sentinel, mode: 'unknown' }, async () => {
        modelCalled = true;
        return { count: 0, rows: [] };
    });
    assert.equal(unknown.response.statusCode, 400);
    assert.deepEqual(unknown.response.body, { error: 'Invalid search mode' });
    assert.equal(modelCalled, false);
});

for (const mode of ['keyword', 'address']) {
    test('combined ' + mode + ' search generates explicit column comparisons for count and rows', async t => {
        const statements = [];
        t.mock.method(models.sequelize, 'query', async sql => {
            statements.push(sql);
            return /count\(/i.test(sql) ? { count: 0 } : [];
        });
        const res = createResponse();
        await getSearchRoute().at(-1).handle({ user: { id: 17 }, query: {
            mode, q: 'sender', subject: 'invoice', from: 'sender', to: 'recipient', folder: 'INBOX', handlingStatus: 'on_hold',
        } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(statements.length, 2);
        for (const sql of statements) {
            assert.match(sql, /"Email"\."folder" = \$folderFilter/);
            assert.match(sql, /"Email"\."handlingStatus" = \$statusFilter/);
            assert.match(sql, /"Email"\."subject" ILIKE \$subjectPattern/);
            assert.match(sql, /"Email"\."from" ILIKE \$fromPattern/);
            assert.match(sql, /"Email"\."to" ILIKE \$toPattern/);
            assert.doesNotMatch(sql, /\b(?:WHERE|AND|OR)\s+\(*\$/);
        }
    });
}

test('Sequelize generates the same static expression and named bind for count and rows', async () => {
    const sequelize = new Sequelize('postgres://user:password@127.0.0.1:5432/email_search_test', {
        logging: false,
    });
    const Email = sequelize.define('Email', {
        id: { type: DataTypes.INTEGER, primaryKey: true },
        from: DataTypes.TEXT,
        to: DataTypes.TEXT,
        cc: DataTypes.TEXT,
        bcc: DataTypes.TEXT,
        receivedAt: DataTypes.DATE,
    }, { tableName: 'Emails', timestamps: false });
    const generated = [];
    sequelize.query = async (sql, options) => {
        generated.push({ sql: String(sql), bind: options.bind });
        return /count\(\*\)/i.test(String(sql)) ? [{ count: '0' }] : [];
    };

    try {
        const search = buildGeneralSearchCondition('Bound.User@Example.TEST', {
            mode: SEARCH_MODES.ADDRESS,
            sequelize,
            operators: Op,
        });
        await Email.findAndCountAll({
            where: search.condition,
            bind: search.bind,
            attributes: ['id'],
            order: [['receivedAt', 'DESC']],
            limit: 20,
            offset: 10,
        });
    } finally {
        await sequelize.close();
    }

    assert.equal(generated.length, 2);
    for (const statement of generated) {
        assert.match(statement.sql, /lower\(\s*coalesce\("Email"\."from", ''\).*"Email"\."bcc"/s);
        assert.match(statement.sql, /LIKE \$emailAddressPattern/);
        assert.doesNotMatch(statement.sql, /Bound\.User|Example\.TEST/);
        assert.deepEqual(statement.bind, { emailAddressPattern: '%bound.user@example.test%', senderNotePattern: '%Bound.User@Example.TEST%' });
    }
    assert.match(generated[0].sql, /count\(\*\)/i);
    assert.match(generated[1].sql, /ORDER BY "Email"\."receivedAt" DESC LIMIT 20 OFFSET 10/);
});

test('search error metric exposes only allowlisted timing and database code', async () => {
    const sentinel = 'private.person@example.test';
    const databaseError = Object.assign(new Error(`query failed for ${sentinel}`), {
        sql: `SELECT * FROM "Emails" WHERE "from" = '${sentinel}'`,
        parameters: [sentinel],
        original: { code: '57014', detail: sentinel },
        request: { headers: { authorization: `Bearer ${sentinel}` } },
    });

    const { result, calls } = await captureConsole('error', () => callSearchHandler({
        q: sentinel,
        mode: 'address',
    }, async () => {
        throw databaseError;
    }));

    assert.equal(result.response.statusCode, 500);
    assert.deepEqual(result.response.body, { error: 'Search failed' });
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /^event=email_search mode=address status=error durationMs=\d+ code=57014$/);
    assert.doesNotMatch(calls[0][0], /private|example|SELECT|Emails|Bearer|parameters/i);

    const metric = buildSearchMetric({
        mode: 'address',
        status: 'error',
        durationMs: 1.6,
        error: { code: `57014 ${sentinel}` },
    });
    assert.equal(
        formatSearchMetric(metric),
        'event=email_search mode=address status=error durationMs=2',
    );
});

for (const mode of ['keyword', 'address']) {
    test(mode + ' binds literal sender-note terms and resolves a single customer within the same account', async () => {
        const term = 'x%_\\$100';
        let options;
        const { response } = await callSearchHandler({ q: term, mode, subject: '$1', accountId: '3' }, async query => {
            options = query;
            return { count: 201, rows: [] };
        });
        assert.equal(response.body.count, 201);
        assert.equal(options.bind.senderNotePattern, '%x\\%\\_\\\\$100%');
        assert.equal(options.bind.subjectPattern, '%$1%');
        const condition = options.where[Op.and][0][Op.and][0];
        const sql = mode === 'address' ? condition.id[Op.in].val : condition[Op.or].at(-1).val;
        assert.match(sql, /EXISTS \(\s*SELECT 1 FROM "SenderNotes" AS sn/);
        assert.match(sql, /sn\."accountId" = "Email"\."accountId"/);
        assert.match(sql, /sn\."note" ILIKE \$senderNotePattern/);
        assert.match(sql, /btrim\(sn\."note"\) <> ''/);
        assert.match(sql, /"replyTo" IS NOT NULL THEN \(\s*SELECT src\."from"/);
        assert.match(sql, /src\."id" = "Email"\."replyTo" AND src\."accountId" = "Email"\."accountId"/);
        assert.match(sql, /AND \(src\."direction" IS NULL OR src\."direction" = 'incoming'\)/);
        assert.match(sql, /WHEN "Email"\."to" !~ .*\[,;\]/);
        assert.match(sql, /count\(DISTINCT lower\(parts\[1\]\)\) = 1/);
        assert.doesNotMatch(sql, /LIMIT 200|\$100/);
    });
}

test('email search uses Beijing whole days, preserves exact times and rejects invalid dates', async () => {
    let receivedAt;
    async function capture(options) {
        receivedAt = options.where[Op.and][0].receivedAt;
        return { count: 0, rows: [] };
    }
    await callSearchHandler({ dateFrom: '2026-03-08', dateTo: '2026-03-08' }, capture);
    assert.equal(receivedAt[Op.gte].toISOString(), '2026-03-07T16:00:00.000Z');
    assert.equal(receivedAt[Op.lt].toISOString(), '2026-03-08T16:00:00.000Z');
    await callSearchHandler({ dateTo: '2026-03-08T01:00:00Z' }, capture);
    assert.equal(receivedAt[Op.lte].toISOString(), '2026-03-08T01:00:00.000Z');
    assert.equal((await callSearchHandler({ dateTo: '2026-02-30' }, capture)).response.statusCode, 400);
});

test('GET /emails, /emails/my-tasks, and /emails/my-processed include SenderNotes-backed hasNotes projection', async () => {
    const originalFindAll = models.Email.findAll;
    const originalCount = models.Email.count;
    const capturedAttributes = [];

    models.Email.count = async () => 0;
    models.Email.findAll = async options => {
        capturedAttributes.push(options.attributes);
        return [];
    };

    try {
        for (const path of ['/emails', '/emails/my-tasks', '/emails/my-processed']) {
            const layer = findRoute(apiRoutes, 'get', path);
            assert.ok(layer, `missing GET ${path}`);
            const handler = layer.route.stack.at(-1).handle;
            const res = createResponse();
            await handler({ query: {}, user: { id: 17 } }, res);
            assert.equal(res.statusCode, 200, `GET ${path} should return 200`);
        }
    } finally {
        models.Email.findAll = originalFindAll;
        models.Email.count = originalCount;
    }

    assert.equal(capturedAttributes.length, 3);
    for (const attrs of capturedAttributes) {
        const aliases = getAttributeAliasMap(attrs);
        const hasNotesSql = aliases.get('hasNotes') || '';
        assert.match(hasNotesSql, /"Email"\."notes" IS NOT NULL/);
        assert.match(hasNotesSql, /FROM "SenderNotes" AS sn/);
        assert.match(hasNotesSql, /WHEN "Email"\."direction" = 'outgoing'/);
    }
});

// Same opt-in, disposable database as emailAddressSearchPostgres.integration.test.js.
// Session-local tables hide any persistent tables for the duration of the transaction.
test('PostgreSQL matches 201 customers without cross-account or ambiguous-recipient leaks', {
    skip: process.env.EMAIL_ADDRESS_SEARCH_DB_INTEGRATION !== '1',
}, async () => {
    const { sequelize, Email } = models;
    assert.equal(process.env.NODE_ENV, 'test');
    assert.match(sequelize.config.database, /email_address_search_test/);
    try {
        await sequelize.transaction(async transaction => {
            await sequelize.query(`
                CREATE TEMP TABLE "Emails" (
                    id integer PRIMARY KEY, "accountId" integer, direction text, "replyTo" integer,
                    "from" text, "to" text, cc text, bcc text, "fromName" text, body text, preview text, subject text, notes text
                ) ON COMMIT DROP;
                CREATE TEMP TABLE "SenderNotes" ("accountId" integer, "normalizedSenderEmail" text, note text) ON COMMIT DROP;
                INSERT INTO "SenderNotes" SELECT 1, 'c' || n || '@example.test', 'findme' FROM generate_series(1,201) n;
                INSERT INTO "SenderNotes" VALUES (1, 'blank@example.test', '  ');
                INSERT INTO "Emails" (id, "accountId", direction, "from")
                    SELECT n, 1, 'incoming', 'Name <C' || n || '@example.test>' FROM generate_series(1,201) n;
                INSERT INTO "Emails" (id, "accountId", direction, "replyTo", "from", "to", notes) VALUES
                    (202, 2, 'incoming', NULL, 'c1@example.test', NULL, NULL),
                    (203, 1, 'outgoing', 1, NULL, 'other@example.test', NULL),
                    (204, 1, 'outgoing', 202, NULL, 'c1@example.test', NULL),
                    (205, 1, 'outgoing', NULL, NULL, 'c1@example.test;', NULL),
                    (206, 1, 'outgoing', NULL, NULL, 'c1@example.test, c2@example.test', NULL),
                    (207, 1, 'outgoing', NULL, NULL, 'c1@example.test c2@example.test', NULL),
                    (208, 1, 'outgoing', 203, NULL, 'c1@example.test', NULL),
                    (209, 1, 'incoming', NULL, 'blank@example.test', NULL, '  '),
                    (210, 1, 'incoming', NULL, 'blank@example.test', NULL, 'message note'),
                    (211, 1, NULL, NULL, 'c1@example.test', NULL, NULL),
                    (212, 1, 'outgoing', 211, NULL, 'other@example.test', NULL);
            `, { transaction });
            const options = { transaction, raw: true, attributes: ['id', buildHasNotesAttribute(sequelize)], order: [['id', 'ASC']] };
            const expected = [...Array.from({ length: 201 }, (_, i) => i + 1), 203, 205, 211, 212];
            for (const mode of ['address', 'keyword']) {
                const { condition, bind } = buildGeneralSearchCondition('findme', { mode, sequelize });
                const rows = await Email.findAll({ ...options, where: condition, bind });
                assert.deepEqual(rows.map(row => row.id), expected);
            }
            const all = await Email.findAll(options);
            assert.deepEqual(all.filter(row => row.hasNotes).map(row => row.id), [...expected, 210].sort((a, b) => a - b));
        });
    } finally {
        await sequelize.close();
    }
});
