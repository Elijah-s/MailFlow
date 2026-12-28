const test = require('node:test');
const assert = require('node:assert/strict');

const {
    assertBotNotificationPermissionActivated,
    filterAuthorizationForClient,
    filterCatalogForClient,
    filterGroupForClient,
    loadActivatedRuntimePermissionKeySet,
    loadResponsePermissionKeySet,
    resolveClientKeysetVersion,
    V2_PERMISSION_KEYS,
    V3_PERMISSION_KEYS,
} = require('../authorization/permissionKeysets');
const { getPermissionCatalog } = require('../authorization/permissionCatalog');

const FROZEN_V2_KEYS = [
    'ai:assist:use',
    'ai:chat:use',
    'ai:config:manage',
    'ai:config:view',
    'analytics:manage',
    'analytics:prompt:manage',
    'analytics:view',
    'announcement:manage',
    'dispute:query',
    'dispute:view',
    'email:assign',
    'email:delete',
    'email:view',
    'email:write',
    'external-api:manage',
    'external-api:view',
    'mail-account:manage',
    'mail-sync:manage',
    'notification:manage',
    'personnel:account:manage',
    'personnel:audit:view',
    'personnel:effective-access:view',
    'personnel:membership:manage',
    'personnel:policy:manage',
    'personnel:view',
    'quality-review:manage',
    'quality-review:view',
    'reply-audit:view',
    'reply-faq:manage',
    'reply-faq:use',
    'ticket-category:manage',
    'token-usage:view',
];

test('authorization keyset defaults old clients to frozen v1 permissions', async () => {
    const req = { headers: {} };
    const keySet = await loadResponsePermissionKeySet(req);

    assert.equal(resolveClientKeysetVersion(req), '1');
    assert.equal(keySet.has('email:view'), true);
    assert.equal(keySet.has('notification:manage'), false);
    assert.equal(keySet.has('auto-reply:view'), false);
    assert.equal(keySet.has('draft:review'), false);
});

test('authorization keyset v2 exposes only runtime keys activated in database catalog', async () => {
    const queries = [];
    const keySet = await loadResponsePermissionKeySet(
        { headers: { 'x-authorization-keyset-version': '2' } },
        {
            models: {
                sequelize: {
                    query: async (sql) => {
                        queries.push(sql);
                        return [[
                            { permissionKey: 'email:view' },
                            { permissionKey: 'notification:manage' },
                            { permissionKey: 'knowledge:chat:use' },
                            { permissionKey: 'unknown:db-key' },
                        ]];
                    },
                },
            },
        }
    );

    assert.match(queries[0], /FROM "PersonnelPermissionCatalog"/);
    assert.equal(keySet.has('email:view'), true);
    assert.equal(keySet.has('notification:manage'), true);
    assert.equal(keySet.has('unknown:db-key'), false);
    assert.equal(keySet.has('knowledge:chat:use'), false);
    assert.equal(V2_PERMISSION_KEYS.length, 32);
    const frozen = FROZEN_V2_KEYS;
    assert.deepEqual(V2_PERMISSION_KEYS, frozen);
});

test('v3 hides email:compose, v4 intersects current catalog with activated keys, unknown versions retain v1', async () => {
    const models = {
        sequelize: {
            query: async () => [[
                { permissionKey: 'knowledge:chat:use' },
                { permissionKey: 'email:view' },
                { permissionKey: 'email:compose' },
                { permissionKey: 'unknown:db-key' },
            ]],
        },
    };
    const v3Keys = await loadResponsePermissionKeySet({ headers: { 'x-authorization-keyset-version': '3' } }, { models });
    assert.deepEqual([...v3Keys].sort(), ['email:view', 'knowledge:chat:use']);
    assert.equal(v3Keys.has('email:compose'), false);
    assert.equal(V3_PERMISSION_KEYS.includes('email:compose'), false);
    assert.equal(V3_PERMISSION_KEYS.includes('knowledge:chat:use'), true);

    const v4Keys = await loadResponsePermissionKeySet({ headers: { 'x-authorization-keyset-version': '4' } }, { models });
    assert.deepEqual([...v4Keys].sort(), ['email:compose', 'email:view', 'knowledge:chat:use']);

    for (const version of ['', '5', '04', 'bogus']) {
        const req = { headers: { 'x-authorization-keyset-version': version } };
        assert.equal(resolveClientKeysetVersion(req), '1');
        assert.equal((await loadResponsePermissionKeySet(req)).has('knowledge:chat:use'), false);
    }
});

test('permission-bearing responses are filtered by the selected keyset', () => {
    const keySet = new Set(['email:view']);
    const authorization = filterAuthorizationForClient({
        state: 'ready',
        isRoot: true,
        effectivePermissionKeys: ['email:view', 'notification:manage'],
        sources: [
            { key: 'email:view', source: 'root' },
            { key: 'notification:manage', source: 'root' },
        ],
        authorizationVersion: '9',
    }, keySet);
    const group = filterGroupForClient({
        id: '2',
        version: 4,
        permissions: [
            { key: 'email:view', tier: 'base' },
            { key: 'notification:manage', tier: 'base' },
        ],
    }, keySet);
    const catalog = filterCatalogForClient(getPermissionCatalog(), keySet);

    assert.deepEqual(authorization.effectivePermissionKeys, ['email:view']);
    assert.deepEqual(authorization.sources, [{ key: 'email:view', source: 'root' }]);
    assert.deepEqual(group.permissions, [{ key: 'email:view', tier: 'base' }]);
    assert.deepEqual(catalog.map(item => item.key), ['email:view']);
    assert.equal(group.version, 4);
});

test('bot notification activation guard requires database catalog activation', async () => {
    await assert.rejects(
        () => assertBotNotificationPermissionActivated({
            models: {
                sequelize: {
                    query: async () => [[{ permissionKey: 'email:view' }]],
                },
            },
        }),
        error => error.code === 'BOT_NOTIFICATION_PERMISSION_NOT_ACTIVATED' && error.status === 409
    );

    const keySet = await loadActivatedRuntimePermissionKeySet({
        models: {
            sequelize: {
                query: async () => [[{ permissionKey: 'notification:manage' }]],
            },
        },
    });
    assert.equal(keySet.has('notification:manage'), true);
});
