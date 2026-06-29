const test = require('node:test');
const assert = require('node:assert/strict');

const draftReplyRoutes = require('../routes/draftReply');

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

function findRoute(method, path) {
    const layer = draftReplyRoutes.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack.at(-1).handle;
}

async function callLegacyHandler(method, path) {
    const handler = findRoute(method, path);
    const res = createResponse();
    await handler({}, res);
    return res;
}

test('legacy DraftReply API routes return 410 disabled responses', async () => {
    const routes = [
        ['post', '/draft-replies/generate'],
        ['get', '/draft-replies/pending'],
        ['get', '/draft-replies/count'],
        ['get', '/draft-replies/:id'],
        ['post', '/draft-replies/:id/approve'],
        ['post', '/draft-replies/:id/edit-approve'],
        ['post', '/draft-replies/:id/reject'],
        ['post', '/draft-replies/:id/regenerate'],
    ];

    for (const [method, path] of routes) {
        const response = await callLegacyHandler(method, path);
        assert.equal(response.statusCode, 410);
        assert.equal(response.body.code, 'LEGACY_DRAFT_REPLY_DISABLED');
        assert.match(response.body.migration, /auto-reply\/v3/);
    }
});
