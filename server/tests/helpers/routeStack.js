'use strict';

function walkRouteLayers(router, visit) {
    for (const layer of router.stack) {
        if (layer.route) {
            visit(layer);
            continue;
        }
        if (layer.name === 'router' && layer.handle && Array.isArray(layer.handle.stack)) {
            walkRouteLayers(layer.handle, visit);
        }
    }
}

function findRoute(router, method, path) {
    let found = null;
    walkRouteLayers(router, layer => {
        if (!found && layer.route.path === path && layer.route.methods[method]) {
            found = layer;
        }
    });
    return found;
}

module.exports = { findRoute, walkRouteLayers };
