const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { Email, EmailTicket, EmailTicketAssignment, EmailProcessingEvent, User, PersonnelGroup, PersonnelGroupMembership, sequelize } = require('../models');
const authorizationService = require('../authorization/authorizationService');
const routes = require('../routes/api');
const { findRoute } = require('./helpers/routeStack');

async function call(path, query = {}, method = 'get', body = {}, userId = 17) {
    const response = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(value) { this.body = value; },
    };
    const handler = findRoute(routes, method, path).route.stack.at(-1).handle;
    await handler({ query, params: { id: '1' }, body, user: { id: userId } }, response);
    return response;
}

// Evaluate the actual Sequelize cursor predicates against tied timestamps and nullable read flags.
function matches(row, where) {
    return Reflect.ownKeys(where).every(key => {
        const value = where[key];
        if (key === Op.and) return value.every(condition => matches(row, condition));
        if (key === Op.or) return value.some(condition => matches(row, condition));
        if (key === 'accountId' && value[Op.in]) return true;
        if (value instanceof Date) return +row[key] === +value;
        if (value?.[Op.eq] !== undefined) return row[key] === value[Op.eq];
        if (value?.[Op.lt] !== undefined) return row[key] < value[Op.lt];
        if (value?.[Op.ne] !== undefined) return row[key] !== value[Op.ne];
        if (value?.[Op.or]) return value[Op.or].includes(row[key]);
        return row[key] === value;
    });
}

function fixture(t, size, processed = false) {
    const data = Array.from({ length: size }, (_, i) => ({
        id: i + 1, assignedTo: 17, isReplied: processed, status: 'assigned', folder: 'INBOX',
        direction: 'incoming', accountId: 3, isRead: [false, null, true][i % 3],
        receivedAt: new Date(1700000000000 + Math.floor(i / 5) * 1000),
    }));
    const count = async ({ where }) => data.filter(row => matches(row, where)).length;
    const find = async ({ where, order, offset, limit, attributes, include }) => {
        assert.deepEqual(order.slice(-2), [['receivedAt', 'DESC'], ['id', 'DESC']]);
        assert.ok(!attributes.some(attr => ['body', 'htmlBody', 'attachments'].includes(attr)));
        assert.equal(include[0].where.removedAt, null);
        assert.equal(include[0].required, true);
        if (order.length === 3) assert.equal(order[0][0].val, 'COALESCE("Email"."isRead", FALSE)');
        return data.filter(row => matches(row, where)).sort((a, b) =>
            (order.length === 3 && Number(a.isRead) - Number(b.isRead)) || b.receivedAt - a.receivedAt || b.id - a.id
        ).slice(offset, offset + limit);
    };
    t.mock.method(Email, 'count', count);
    t.mock.method(Email, 'findAll', find);
    t.mock.method(Email, 'findAndCountAll', async options => ({ count: await count(options), rows: await find(options) }));
    return data;
}

for (const path of ['/emails/my-tasks', '/emails/my-processed']) {
    for (const size of [0, 100, 101, 205]) {
        test(path + ' preserves legacy arrays and pages ' + size + ' rows with full counts', async t => {
            const data = fixture(t, size, path.endsWith('processed'));
            const expected = data.slice().sort((a, b) => (path.endsWith('tasks') && Number(a.isRead) - Number(b.isRead)) || b.id - a.id);
            if (size) data.push({ ...data[0], assignedTo: 18 }, { ...data[0], isReplied: !data[0].isReplied });
            const legacy = await call(path);
            assert.deepEqual(legacy.body, expected.slice(0, 100));
            const results = [];
            let query = { paginated: '1' };
            do {
                const { code, body } = await call(path, query);
                assert.equal(code, 200);
                assert.equal(body.count, size);
                assert.equal(body.unreadCount, expected.filter(item => !item.isRead).length);
                assert.equal(body.limit, 100);
                results.push(...body.results);
                query = { cursor: body.nextCursor };
            } while (query.cursor && results.length <= size);
            assert.deepEqual(results, expected);
            assert.equal(query.cursor, null);
            assert.deepEqual((await call(path, { offset: '3', limit: '2' })).body.results, expected.slice(3, 5));
        });
    }
}

for (const path of ['/emails', '/emails/search', '/emails/my-tasks', '/emails/my-processed']) {
    test(path + ' is stable across inserts and rejects invalid or cross-scope cursors', async t => {
        const data = fixture(t, 10, path.endsWith('processed'));
        const query = { accountId: '3', folder: 'INBOX', limit: '2' };
        const original = (await call(path, { ...query, limit: '100' })).body.results;
        const first = await call(path, query);
        assert.equal(first.code, 200);
        const cursor = first.body.nextCursor;
        assert.match(cursor, /^[A-Za-z0-9_-]+$/);
        data.push({ ...data[9], id: 11, isRead: null });
        const next = await call(path, { ...query, cursor, limit: '100', offset: '3' });
        assert.equal(next.code, 200);
        assert.equal(next.body.count, 11);
        if (path !== '/emails/search') assert.equal(next.body.unreadCount, 8);
        assert.deepEqual([...first.body.results, ...next.body.results], original);
        assert.equal((await call(path, { ...query, cursor, folder: 'SENT' })).code, 400);
        assert.equal((await call(path, { ...query, cursor }, 'get', {}, 18)).code, 400);
        for (const invalid of ['', 'bad!', 'e30', ['test'], 'x'.repeat(300)]) {
            assert.equal((await call(path, { ...query, cursor: invalid })).code, 400);
        }
    });
}

function mockMutation(t, assignedTo) {
    const tx = { LOCK: { UPDATE: 'UPDATE' } };
    const email = {
        id: 1, assignedTo, status: 'resolved', isReplied: true,
        async update(values, options) {
            assert.equal(options.transaction, tx);
            Object.assign(this, values);
        },
    };
    t.mock.method(sequelize, 'transaction', callback => callback(tx));
    t.mock.method(sequelize, 'query', async () => []);
    t.mock.method(Email, 'findByPk', async () => email);
    t.mock.method(EmailTicket, 'findAll', async () => []);
    t.mock.method(EmailTicket, 'update', async () => assert.fail('must not reopen tickets'));
    t.mock.method(EmailProcessingEvent, 'bulkCreate', async rows => rows);
    t.mock.method(User, 'findByPk', async (id, options) => {
        const record = {
            id: Number(id),
            username: `agent${id}`,
            displayName: 'Agent ' + id,
            role: 'agent',
            department: 'agent',
            isActive: true,
        };
        if (Array.isArray(options?.attributes)) {
            return Object.fromEntries(options.attributes.map(key => [key, record[key]]));
        }
        return record;
    });
    t.mock.method(PersonnelGroupMembership, 'findByPk', async id => ({
        userId: Number(id),
        groupId: '10',
        position: 'member',
        allowEmailAssignment: false,
    }));
    t.mock.method(PersonnelGroup, 'findByPk', async () => ({
        id: '10',
        name: '客服一组',
        kind: 'customer_service',
        isActive: true,
        permissions: [],
    }));
    t.mock.method(authorizationService, 'verifyActorPermissionsInTransaction', async () => ({
        snapshot: { state: 'ready', isRoot: false, group: { id: '10', kind: 'customer_service' } },
        groupKind: 'customer_service',
        groupId: '10',
    }));
}

for (const assignedTo of [17, null]) {
    test('PATCH reopens resolved email with assignee ' + assignedTo + ' and respects explicit status', async t => {
        mockMutation(t, assignedTo);
        const result = await call('/emails/:id', {}, 'patch', { handlingStatus: 'pending_verification' });
        assert.equal(result.code, 200);
        assert.equal(result.body.email.isReplied, false);
        assert.equal(result.body.email.status, assignedTo ? 'assigned' : 'pending');
        assert.deepEqual(result.body.email.assignee, assignedTo ? { displayName: 'Agent 17' } : null);
        assert.equal(EmailProcessingEvent.bulkCreate.mock.calls[0].arguments[0][0].eventType, 'reopened');
        await call('/emails/:id', {}, 'patch', { status: 'resolved' });
        const explicit = await call('/emails/:id', {}, 'patch', { handlingStatus: 'pending_verification', status: 'resolved' });
        assert.equal(explicit.body.email.status, 'resolved');
    });
}

test('assignment responses include the authoritative display name and clear it on unassign', async t => {
    mockMutation(t, null);
    const assigned = await call('/emails/:id/assign', {}, 'post', { agentId: 17 });
    assert.equal(assigned.code, 200);
    assert.deepEqual(assigned.body.email.assignee, { displayName: 'Agent 17' });
    assert.equal(assigned.body.email.status, 'assigned');
    const unassigned = await call('/emails/:id/assign', {}, 'post', { agentId: null });
    assert.equal(unassigned.code, 200);
    assert.equal(unassigned.body.email.assignee, null);
    assert.equal(unassigned.body.email.status, 'pending');
});

test('POST /emails/:id/assign and PATCH /emails/:id return 400 INVALID_ASSIGNEE on missing or ineligible targets', async t => {
    mockMutation(t, null);
    const missing = await call('/emails/:id/assign', {}, 'post', {});
    assert.equal(missing.code, 400);
    assert.equal(missing.body.code, 'INVALID_ASSIGNEE');

    t.mock.method(PersonnelGroup, 'findByPk', async () => ({
        id: '20',
        name: '支持组',
        kind: 'support',
        isActive: true,
        permissions: [],
    }));
    t.mock.method(User, 'findByPk', async () => ({
        id: 27,
        username: 'sup27',
        displayName: 'Support 27',
        role: 'agent',
        department: 'support',
        isActive: true,
    }));
    t.mock.method(PersonnelGroupMembership, 'findByPk', async () => ({
        userId: 27,
        groupId: '20',
        position: null,
        allowEmailAssignment: false,
    }));

    const postRejected = await call('/emails/:id/assign', {}, 'post', { agentId: 27 });
    assert.equal(postRejected.code, 400);
    assert.equal(postRejected.body.code, 'INVALID_ASSIGNEE');

    const patchRejected = await call('/emails/:id', {}, 'patch', { assignedTo: 27 });
    assert.equal(patchRejected.code, 400);
    assert.equal(patchRejected.body.code, 'INVALID_ASSIGNEE');
});

test('POST /emails/:id/assign, PATCH /emails/:id, and POST /emails/:id/close enforce in-transaction actor re-verification and live group snapshot', async t => {
    mockMutation(t, null);
    const inactiveErr = Object.assign(new Error('账号已被停用或登录状态失效'), { status: 401, code: 'ACCOUNT_INACTIVE' });
    const deniedErr = Object.assign(new Error('您没有执行此操作的权限'), { status: 403, code: 'PERMISSION_DENIED' });

    t.mock.method(authorizationService, 'verifyActorPermissionsInTransaction', async () => { throw inactiveErr; });
    const assignDisabled = await call('/emails/:id/assign', {}, 'post', { agentId: 17 });
    assert.equal(assignDisabled.code, 401);
    assert.equal(assignDisabled.body.code, 'ACCOUNT_INACTIVE');

    const patchDisabled = await call('/emails/:id', {}, 'patch', { handlingStatus: 'pending_verification' });
    assert.equal(patchDisabled.code, 401);
    assert.equal(patchDisabled.body.code, 'ACCOUNT_INACTIVE');

    t.mock.method(authorizationService, 'verifyActorPermissionsInTransaction', async () => { throw deniedErr; });
    const closeRevoked = await call('/emails/:id/close', {}, 'post', { reason: 'no_reply' });
    assert.equal(closeRevoked.code, 403);
    assert.equal(closeRevoked.body.code, 'PERMISSION_DENIED');

    // Close uses live lock-verified group snapshot (support) even if stale req.user.authorization said customer_service
    const recordedEvents = [];
    t.mock.method(EmailProcessingEvent, 'bulkCreate', async rows => {
        recordedEvents.push(...rows);
        return rows;
    });
    t.mock.method(EmailTicket, 'findAll', async () => [{
        id: 77,
        emailId: 1,
        status: 'open',
        assignedTo: null,
        notes: null,
        category: null,
        async update(values) { Object.assign(this, values); },
    }]);
    t.mock.method(EmailTicketAssignment, 'create', async row => row);
    t.mock.method(authorizationService, 'verifyActorPermissionsInTransaction', async () => ({
        snapshot: { state: 'ready', isRoot: false, group: { id: '20', kind: 'support' } },
        groupKind: 'support',
        groupId: '20',
    }));

    const handler = findRoute(routes, 'post', '/emails/:id/close').route.stack.at(-1).handle;
    const closeRes = { code: 200, status(c) { this.code = c; return this; }, json(v) { this.body = v; } };
    await handler({
        params: { id: '1' },
        body: { reason: 'no_reply' },
        user: {
            id: 17,
            displayName: 'Moved Operator',
            authorization: { isRoot: false, group: { id: '10', kind: 'customer_service' } },
        },
    }, closeRes);
    assert.equal(closeRes.code, 200);
    const autoAssignEvent = recordedEvents.find(ev => ev.eventType === 'assigned');
    assert.equal(autoAssignEvent.metadata.assignmentKind, 'auto_close');
    assert.equal(autoAssignEvent.metadata.assigneeGroupKind, 'support');
    assert.equal(autoAssignEvent.metadata.assigneeGroupId, '20');
});

for (const path of ['/emails','/emails/my-tasks','/emails/my-processed','/emails/search']) {
    test(path + ' skips statistics only on validated cursor continuations', async t => {
        fixture(t,1000,path.endsWith('processed'));
        const expected = [];
        for (const light of [false,true]) {
            const ids = [];
            for (const model of [Email.count,Email.findAll,Email.findAndCountAll]) model.mock.resetCalls();
            let cursor;
            do {
                const query = {limit:'100',folder:'INBOX',accountId:'3', ...(light ? {includeCounts:'0'} : {})};
                if (cursor) query.cursor = cursor;
                const {code,body} = await call(path,query);
                assert.equal(code,200);
                if (cursor && light) {
                    assert.equal('count' in body,false);
                    assert.equal('unreadCount' in body,false);
                } else assert.equal(body.count,1000);
                ids.push(...body.results.map(row=>row.id));
                cursor = body.nextCursor;
            } while (cursor && ids.length <= 1000);
            assert.equal(new Set(ids).size,1000);
            if (light) assert.deepEqual(ids,expected);
            else expected.push(...ids);
            const queries = Email.count.mock.callCount()+Email.findAll.mock.callCount()+2*Email.findAndCountAll.mock.callCount();
            assert.equal(queries,path==='/emails/search' ? (light?11:20) : (light?12:30));
        }
        assert.equal((await call(path,{cursor:'invalid',includeCounts:'0'})).code,400);
    });
}
