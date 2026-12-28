const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { hasPermission } = require('../middleware/permissions');
const service = require('../authorization/personnelAuthorizationService');
const {
    filterAuthorizationForClient,
    filterCatalogForClient,
    filterGroupForClient,
    filterGroupsForClient,
    loadResponsePermissionKeySet,
} = require('../authorization/permissionKeysets');
const { useInfrastructure } = require('../authorization/routeRegistry');

const router = express.Router();

const PERMISSION_GUARD_META = Symbol.for('mailflow.permission.guard');

function requireAuthorization(permissionKey) {
    const middleware = (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: '未授权', code: 'AUTH_REQUIRED', requestId: req.id || null });
        }
        if (!hasPermission(req.user, permissionKey)) {
            return res.status(403).json({
                error: '权限不足',
                code: 'AUTH_PERMISSION_DENIED',
                requiredPermission: permissionKey,
                requestId: req.id || null,
            });
        }
        return next();
    };
    Object.defineProperty(middleware, PERMISSION_GUARD_META, {
        configurable: false,
        enumerable: false,
        value: Object.freeze({ kind: 'permission', permission: permissionKey }),
    });
    return middleware;
}

function requireAnyAuthorization(permissionKeys) {
    const middleware = (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: '未授权', code: 'AUTH_REQUIRED', requestId: req.id || null });
        }
        if (!permissionKeys.some(permissionKey => hasPermission(req.user, permissionKey))) {
            return res.status(403).json({
                error: '权限不足',
                code: 'AUTH_PERMISSION_DENIED',
                requiredAnyPermission: permissionKeys,
                requestId: req.id || null,
            });
        }
        return next();
    };
    Object.defineProperty(middleware, PERMISSION_GUARD_META, {
        configurable: false,
        enumerable: false,
        value: Object.freeze({ kind: 'any-permission', permissions: Object.freeze([...permissionKeys]) }),
    });
    return middleware;
}

function asyncRoute(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (error) {
            next(error);
        }
    };
}

function handlePersonnelError(error, req, res, next) {
    if (!error?.status) return next(error);
    return res.status(error.status).json({
        error: error.message,
        code: error.code || 'PERSONNEL_AUTHORIZATION_ERROR',
        requestId: req.id || null,
    });
}

router.get('/permissions/catalog', authMiddleware, asyncRoute(async (req, res) => {
    const permissionKeySet = await loadResponsePermissionKeySet(req);
    res.json({ catalog: filterCatalogForClient(service.serializeCatalog(), permissionKeySet) });
}));

router.get(
    '/personnel-groups',
    authMiddleware,
    requireAnyAuthorization([
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
        'personnel:effective-access:view',
    ]),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        res.json({ groups: filterGroupsForClient(await service.listGroups(), permissionKeySet) });
    })
);

router.post(
    '/personnel-groups',
    authMiddleware,
    requireAuthorization('personnel:policy:manage'),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        const group = await service.createCustomerServiceGroup({
            actorUserId: req.user.id,
            requestId: req.id || null,
            name: req.body?.name,
            description: req.body?.description,
        });
        res.status(201).json({ group: filterGroupForClient(group, permissionKeySet) });
    })
);

router.get(
    '/personnel-groups/members',
    authMiddleware,
    requireAnyAuthorization([
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
    ]),
    asyncRoute(async (_req,res) => res.json(await service.listAllGroupMembers()))
);

router.get(
    '/personnel-groups/:id',
    authMiddleware,
    requireAnyAuthorization([
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
        'personnel:effective-access:view',
    ]),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        res.json({ group: filterGroupForClient(await service.getGroup(req.params.id), permissionKeySet) });
    })
);

router.patch(
    '/personnel-groups/:id',
    authMiddleware,
    requireAuthorization('personnel:policy:manage'),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        const group = await service.updateGroup({
            actorUserId: req.user.id,
            requestId: req.id || null,
            groupId: req.params.id,
            version: req.body?.version,
            name: req.body?.name,
            description: req.body?.description,
            isActive: req.body?.isActive,
        });
        res.json({ group: filterGroupForClient(group, permissionKeySet) });
    })
);

router.delete(
    '/personnel-groups/:id',
    authMiddleware,
    requireAuthorization('personnel:policy:manage'),
    asyncRoute(async (req, res) => {
        res.json(await service.deleteGroup({
            actorUserId: req.user.id,
            requestId: req.id || null,
            groupId: req.params.id,
            version: req.body?.version || req.query?.version,
        }));
    })
);

router.put(
    '/personnel-groups/:id/permissions',
    authMiddleware,
    requireAuthorization('personnel:policy:manage'),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        const group = await service.replaceGroupPermissions({
            actorUserId: req.user.id,
            requestId: req.id || null,
            groupId: req.params.id,
            version: req.body?.version,
            base: req.body?.base,
            leaderExtra: req.body?.leaderExtra,
            clientPermissionKeySet: permissionKeySet,
        });
        res.json({ group: filterGroupForClient(group, permissionKeySet) });
    })
);

router.put(
    '/personnel-groups/:id/default',
    authMiddleware,
    requireAuthorization('personnel:policy:manage'),
    asyncRoute(async (req, res) => {
        res.json(await service.setDefaultCustomerServiceGroup({
            actorUserId: req.user.id,
            requestId: req.id || null,
            groupId: req.params.id,
            version: req.body?.version,
        }));
    })
);

router.get(
    '/personnel-groups/:id/members',
    authMiddleware,
    requireAnyAuthorization([
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
    ]),
    asyncRoute(async (req, res) => {
        if (typeof service.listGroupMembersWithVersion === 'function') {
            res.json(await service.listGroupMembersWithVersion(req.params.id));
            return;
        }
        res.json({ members: await service.listGroupMembers(req.params.id) });
    })
);

router.get(
    '/users/additional-support-access',
    authMiddleware,
    requireAnyAuthorization([
        'personnel:membership:manage',
        'personnel:account:manage',
        'personnel:effective-access:view',
    ]),
    asyncRoute(async (req, res) => {
        res.json(await service.listAdditionalSupportAccesses());
    })
);

router.put(
    '/users/:id/group-membership',
    authMiddleware,
    requireAuthorization('personnel:membership:manage'),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        const result = await service.moveUserMembership({
            actorUserId: req.user.id,
            requestId: req.id || null,
            userId: req.params.id,
            groupId: req.body?.groupId,
            position: req.body?.position,
        });
        res.json({
            ...result,
            membership: result.membership ? {
                ...result.membership,
                group: filterGroupForClient(result.membership.group, permissionKeySet),
            } : result.membership,
            effectiveAuthorization: filterAuthorizationForClient(result.effectiveAuthorization, permissionKeySet),
        });
    })
);

router.put(
    '/users/:id/additional-support-access',
    authMiddleware,
    requireAuthorization('personnel:membership:manage'),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        const result = await service.setAdditionalSupportAccess({
            actorUserId: req.user.id,
            requestId: req.id || null,
            userId: req.params.id,
            enabled: req.body?.enabled,
            expectedAuthorizationVersion: req.body?.expectedAuthorizationVersion,
        });
        res.json({
            ...result,
            effectiveAuthorization: filterAuthorizationForClient(result.effectiveAuthorization, permissionKeySet),
        });
    })
);

router.put(
    '/users/:id/email-assignment',
    authMiddleware,
    requireAuthorization('personnel:membership:manage'),
    asyncRoute(async (req, res) => {
        res.json(await service.setUserEmailAssignment({
            actorUserId: req.user.id,
            requestId: req.id || null,
            userId: req.params.id,
            enabled: req.body?.enabled,
            expectedAuthorizationVersion: req.body?.expectedAuthorizationVersion,
        }));
    })
);

router.put(
    '/users/:id/permission-overrides/:permissionKey',
    authMiddleware,
    requireAuthorization('personnel:policy:manage'),
    asyncRoute(async (req, res) => {
        res.json(await service.setPermissionOverride({
            actorUserId: req.user.id,
            requestId: req.id || null,
            userId: req.params.id,
            permissionKey: req.params.permissionKey,
            effect: req.body?.effect,
        }));
    })
);

router.get(
    '/users/:id/effective-permissions',
    authMiddleware,
    requireAuthorization('personnel:effective-access:view'),
    asyncRoute(async (req, res) => {
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        res.json({ authorization: filterAuthorizationForClient(await service.getEffectivePermissions(req.params.id), permissionKeySet) });
    })
);

router.get(
    '/personnel-authorization-audit',
    authMiddleware,
    requireAuthorization('personnel:audit:view'),
    asyncRoute(async (req, res) => {
        res.json(await service.listAuthorizationAudit(req.query));
    })
);

useInfrastructure(
    router,
    'personnel-authorization.error-handler',
    'Personnel authorization router normalizes known service errors before the app fallback.',
    handlePersonnelError
);

module.exports = router;
