const expressPackage = require('express/package.json');
const {
    getOperationById,
    getOperationRegistry,
    validateOperationRegistry,
} = require('./operationRegistry');
const { getPermissionCatalog } = require('./permissionCatalog');

const AUTHZ_LAYER_MARK = Symbol.for('mailflow.authorization.layer');

const GATE0_BASELINE = Object.freeze({
    expressVersion: '4.22.3',
    directAppRoutes: 2,
    routerRoutes: 177,
    terminalUses: 1,
    routerContainers: 16,
    appInfrastructure: 4,
    routerInfrastructure: 3,
    frameworkLayers: 2,
    fallbacks: 2,
});

const FINAL_TARGET = Object.freeze({
    directAppRoutes: 2,
    routerRoutes: 216,
    terminalUses: 0,
    routerContainers: 18,
    appInfrastructure: 5,
    routerInfrastructure: 4,
    frameworkLayers: 2,
    fallbacks: 2,
});

const KNOWN_CONTAINER_IDS = new Set([
    'auth',
    'users',
    'tickets',
    'api',
    'ai',
    'reply-faq',
    'sync',
    'upload',
    'analytics',
    'reply-audit',
    'quality-review',
    'token-usage',
    'external',
    'personnel-authorization',
    'bot-notification',
    'knowledge-qa',
    'knowledge-admin',
    'ai-reply',
]);

const KNOWN_INFRASTRUCTURE_IDS = new Set([
    'app.runtime-metrics',
    'app.security-headers',
    'app.cors',
    'app.json-parser',
    'app.urlencoded-parser',
    'users.auth',
    'quality-review.auth',
    'quality-review.access',
    'personnel-authorization.error-handler',
]);

const KNOWN_FALLBACK_IDS = new Set([
    'http.not-found',
    'http.error',
]);

const CATALOG_COVERAGE_EXEMPTIONS = new Set([]);

function authorizedRoute(target, method, path, operationId, ...handlers) {
    if (!operationId) throw new Error('authorizedRoute requires operationId');
    assertKnownOperation(operationId);
    const before = getStackLength(target);
    target[method](path, ...handlers);
    markNewLayers(target, before, {
        kind: 'terminal-route',
        id: operationId,
        method: method.toLowerCase(),
        path,
    });
}

function mountAuthorizedRouter(target, path, containerId, router) {
    if (!KNOWN_CONTAINER_IDS.has(containerId)) {
        throw new Error(`Unknown router container id: ${containerId}`);
    }
    markRouterTerminalRoutes(containerId, router);
    const before = getStackLength(target);
    target.use(path, router);
    markNewLayers(target, before, {
        kind: 'router-container',
        id: containerId,
        path,
    });
}

function markRouterTerminalRoutes(containerId, router) {
    for (const layer of getStack(router)) {
        if (!layer.route) {
            if (layer.name === 'router' && Array.isArray(layer.handle?.stack)) {
                markRouterTerminalRoutes(containerId, layer.handle);
            }
            continue;
        }
        if (layer[AUTHZ_LAYER_MARK]) continue;
        const methods = Object.keys(layer.route.methods).sort().join('.');
        const routePath = normalizeRoutePath(layer.route.path);
        const operationId = `${containerId}.${methods}.${routePath}`;
        assertKnownOperation(operationId);
        markLayer(layer, {
            kind: 'terminal-route',
            id: operationId,
            method: methods,
            path: layer.route.path,
        });
    }
}

function useInfrastructure(target, pathOrId, idOrHandler, rationaleOrHandler, maybeHandler) {
    let path = '/';
    let infrastructureId;
    let rationale;
    let handler;

    if (maybeHandler !== undefined) {
        path = pathOrId;
        infrastructureId = idOrHandler;
        rationale = rationaleOrHandler;
        handler = maybeHandler;
    } else {
        infrastructureId = pathOrId;
        rationale = idOrHandler;
        handler = rationaleOrHandler;
    }

    if (!KNOWN_INFRASTRUCTURE_IDS.has(infrastructureId)) {
        throw new Error(`Unknown infrastructure id: ${infrastructureId}`);
    }
    if (!rationale) throw new Error(`Infrastructure ${infrastructureId} requires rationale`);

    const before = getStackLength(target);
    if (path === '/') {
        target.use(handler);
    } else {
        target.use(path, handler);
    }
    markNewLayers(target, before, {
        kind: 'infrastructure',
        id: infrastructureId,
        path,
        rationale,
    });
}

function authorizedFallback(app, kind, operationId, handler) {
    if (!KNOWN_FALLBACK_IDS.has(operationId)) {
        throw new Error(`Unknown fallback id: ${operationId}`);
    }
    assertKnownOperation(operationId);
    const before = getStackLength(app);
    app.use(handler);
    markNewLayers(app, before, {
        kind: 'fallback',
        fallbackKind: kind,
        id: operationId,
        path: '*',
    });
}

function markNewLayers(target, before, metadata) {
    markExpectedExpressFrameworkLayers(target);
    const stack = getStack(target);
    const changedLayers = stack.slice(before);
    if (changedLayers.length === 0) {
        throw new Error(`No Express layer registered for ${metadata.id}`);
    }

    for (const layer of changedLayers) {
        if (layer[AUTHZ_LAYER_MARK]) continue;
        markLayer(layer, metadata);
    }
}

function markLayer(layer, metadata) {
    if (layer[AUTHZ_LAYER_MARK]) {
        throw new Error(`Express layer already marked: ${metadata.id}`);
    }

    Object.defineProperty(layer, AUTHZ_LAYER_MARK, {
        configurable: false,
        enumerable: false,
        value: Object.freeze({ ...metadata }),
    });
}

function markExpectedExpressFrameworkLayers(target) {
    const stack = getStack(target);
    if (stack.length < 2) return;
    if (stack[0][AUTHZ_LAYER_MARK] && stack[1][AUTHZ_LAYER_MARK]) return;
    if (stack[0].name !== 'query' && stack[1].name !== 'expressInit') return;

    if (expressPackage.version !== GATE0_BASELINE.expressVersion) {
        throw new Error(`Unexpected Express version: ${expressPackage.version}`);
    }
    if (stack[0].name !== 'query' || stack[1].name !== 'expressInit') {
        throw new Error('Unexpected Express implicit framework layer order');
    }
    if (stack[0].route || stack[1].route || stack[0].handle?.length !== 3 || stack[1].handle?.length !== 3) {
        throw new Error('Unexpected Express implicit framework layer shape');
    }

    markLayer(stack[0], { kind: 'framework', id: 'express-4.22.3.query', path: '/' });
    markLayer(stack[1], { kind: 'framework', id: 'express-4.22.3.expressInit', path: '/' });
}

function getStackLength(target) {
    return getStack(target).length;
}

function getStack(target) {
    const stack = target?._router?.stack || target?.stack;
    if (!stack) return [];
    return stack;
}

function getLayerAuthorizationMark(layer) {
    return layer[AUTHZ_LAYER_MARK] || null;
}

function traverseAuthorizationLayers(app) {
    const result = {
        directAppRoutes: [],
        routerRoutes: [],
        terminalUses: [],
        routerContainers: [],
        appInfrastructure: [],
        routerInfrastructure: [],
        frameworkLayers: [],
        fallbacks: [],
        unmarkedLayers: [],
        invalidLayers: [],
    };

    for (const layer of getStack(app)) {
        visitLayer(layer, 'app', result);
    }

    return result;
}

function visitLayer(layer, context, result) {
    const mark = getLayerAuthorizationMark(layer);

    if (layer.route) {
        if (context === 'app') {
            result.directAppRoutes.push(routeSummary(layer, mark, context));
        } else {
            result.routerRoutes.push(routeSummary(layer, mark, context));
        }
        validateRouteMarker(layer, mark, result);
        return;
    }

    if (!mark) {
        // Container routers may mount nested sub-routers. They are structural
        // layers, not authorization containers in their own right; descend into
        // them so their terminal routes keep the container's operation ids.
        if (context !== 'app' && layer.name === 'router' && Array.isArray(layer.handle?.stack)) {
            for (const childLayer of layer.handle.stack) {
                visitLayer(childLayer, context, result);
            }
            return;
        }
        result.unmarkedLayers.push(layerSummary(layer, context, null));
        return;
    }

    switch (mark.kind) {
        case 'framework':
            result.frameworkLayers.push(layerSummary(layer, context, mark));
            break;
        case 'infrastructure':
            if (context === 'app') result.appInfrastructure.push(layerSummary(layer, context, mark));
            else result.routerInfrastructure.push(layerSummary(layer, context, mark));
            break;
        case 'router-container':
            result.routerContainers.push(layerSummary(layer, context, mark));
            if (!layer.handle?.stack) {
                result.invalidLayers.push(`Router container ${mark.id} has no child stack`);
                return;
            }
            for (const childLayer of layer.handle.stack) {
                visitLayer(childLayer, mark.id, result);
            }
            break;
        case 'terminal-use':
            result.terminalUses.push(layerSummary(layer, context, mark));
            break;
        case 'fallback':
            result.fallbacks.push(layerSummary(layer, context, mark));
            break;
        default:
            result.invalidLayers.push(`Unknown layer kind: ${mark.kind}`);
    }
}

function validateRouteMarker(layer, mark, result) {
    if (!mark) {
        result.invalidLayers.push(`Route layer is missing terminal-route marker: ${layer.route.path}`);
        return;
    }
    if (mark.kind !== 'terminal-route') {
        result.invalidLayers.push(`Route layer has non-route marker ${mark.kind}:${mark.id}`);
    }
}

function routeSummary(layer, mark, context) {
    return {
        context,
        path: layer.route.path,
        methods: Object.keys(layer.route.methods).sort(),
        id: mark?.id || null,
        kind: mark?.kind || null,
    };
}

function layerSummary(layer, context, mark) {
    return {
        context,
        id: mark?.id || null,
        kind: mark?.kind || null,
        path: mark?.path || null,
        fallbackKind: mark?.fallbackKind || null,
        name: layer.name,
        regexp: String(layer.regexp),
    };
}

function assertGate0RouteInventory(app) {
    return assertRouteInventory(app, GATE0_BASELINE);
}

function assertFinalRouteInventory(app) {
    return assertRouteInventory(app, FINAL_TARGET);
}

function assertRouteInventory(app, expected) {
    return assertInventory(traverseAuthorizationLayers(app), expected);
}

function assertInventory(inventory, expected, errors = []) {
    validateOperationRegistry();

    checkCount(errors, 'direct app routes', inventory.directAppRoutes.length, expected.directAppRoutes);
    checkCount(errors, 'router routes', inventory.routerRoutes.length, expected.routerRoutes);
    checkCount(errors, 'terminal uses', inventory.terminalUses.length, expected.terminalUses);
    checkCount(errors, 'router containers', inventory.routerContainers.length, expected.routerContainers);
    checkCount(errors, 'app infrastructure', inventory.appInfrastructure.length, expected.appInfrastructure);
    checkCount(errors, 'router infrastructure', inventory.routerInfrastructure.length, expected.routerInfrastructure);
    checkCount(errors, 'framework layers', inventory.frameworkLayers.length, expected.frameworkLayers);
    checkCount(errors, 'fallbacks', inventory.fallbacks.length, expected.fallbacks);

    if (inventory.unmarkedLayers.length > 0) {
        errors.push(`Unmarked non-route layers: ${inventory.unmarkedLayers.map(layer => `${layer.context}:${layer.name}`).join(', ')}`);
    }
    if (inventory.invalidLayers.length > 0) {
        errors.push(...inventory.invalidLayers);
    }
    validateDeclaredOperationCoverage(inventory, errors);

    if (errors.length > 0) {
        const error = new Error(`Route authorization inventory validation failed: ${errors.join('; ')}`);
        error.code = 'ROUTE_AUTHORIZATION_INVENTORY_INVALID';
        error.details = errors;
        error.inventory = inventory;
        throw error;
    }

    return inventory;
}

function assertKnownOperation(operationId) {
    if (!getOperationById(operationId)) {
        throw new Error(`Unknown operation id: ${operationId}`);
    }
}

function validateDeclaredOperationCoverage(inventory, errors) {
    const terminalEntries = [
        ...inventory.directAppRoutes,
        ...inventory.routerRoutes,
        ...inventory.terminalUses,
        ...inventory.fallbacks,
    ];
    const declaredIds = new Set(getOperationRegistry().map(item => item.id));
    const terminalIds = new Set();
    const seenShapes = new Set();

    for (const entry of terminalEntries) {
        if (!entry.id) {
            errors.push(`Terminal entry missing operation id: ${entry.context}:${entry.path}`);
            continue;
        }
        if (!declaredIds.has(entry.id)) {
            errors.push(`Terminal entry uses undeclared operation id: ${entry.id}`);
        }
        if (terminalIds.has(entry.id)) {
            errors.push(`Duplicate terminal operation id in mounted stack: ${entry.id}`);
        }
        terminalIds.add(entry.id);

        const methods = entry.methods?.join(',') || 'USE';
        const shape = `${entry.context}:${methods}:${entry.path}:${entry.fallbackKind || ''}`;
        if (seenShapes.has(shape)) {
            errors.push(`Duplicate terminal method/path shape: ${shape}`);
        }
        seenShapes.add(shape);
    }

    for (const id of declaredIds) {
        if (!terminalIds.has(id)) {
            errors.push(`Declared operation id is not mounted: ${id}`);
        }
    }

    const consumedKeys = new Set(getOperationRegistry()
        .flatMap(item => [
            item.permissionKey,
            ...(item.anyPermissionKeys || []),
        ])
        .filter(Boolean));
    for (const item of getPermissionCatalog()) {
        if (!consumedKeys.has(item.key) && !CATALOG_COVERAGE_EXEMPTIONS.has(item.key)) {
            errors.push(`Catalog key has no declared route consumer or exemption: ${item.key}`);
        }
    }
}

function normalizeRoutePath(path) {
    if (typeof path === 'string') {
        return path
            .replace(/^\//, '')
            .replace(/\//g, '.')
            .replace(/:/g, 'by-')
            .replace(/[^A-Za-z0-9_.-]+/g, '-')
            || 'root';
    }
    return String(path).replace(/[^A-Za-z0-9_.-]+/g, '-');
}

function checkCount(errors, label, actual, expected) {
    if (actual !== expected) {
        errors.push(`Expected ${expected} ${label}, found ${actual}`);
    }
}

module.exports = {
    authorizedRoute,
    mountAuthorizedRouter,
    useInfrastructure,
    authorizedFallback,
    getLayerAuthorizationMark,
    traverseAuthorizationLayers,
    assertGate0RouteInventory,
    assertFinalRouteInventory,
};
