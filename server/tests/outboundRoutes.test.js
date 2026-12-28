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

// Load only error types against fake models; importing the real models loads dotenv.
const restoreModels = installModule(require.resolve('../models'), {});
let outboundErrors;
let MailAccountLifecycleError;
try {
    outboundErrors = require('../services/outboundSendService');
    ({ MailAccountLifecycleError } = require('../services/mailAccountLifecycleService'));
} finally {
    restoreModels();
}
const { OutboundSendError, OUTBOUND_SEND_CODES } = outboundErrors;
const { AttachmentValidationError } = require('../services/replyAttachmentService');

function loadRoutes(t, { sendError = null, originalEmail = { id: 12, MailAccount: { id: 3 } } } = {}) {
    const calls = { loaded: [], reply: [], forward: [] };
    const sentEmail = { id: 90, messageId: '<sent@example.com>' };
    const pass = (_req, _res, next) => next();
    const send = operation => async options => {
        calls[operation].push(options);
        if (sendError) throw sendError;
        return { sendResult: { messageId: sentEmail.messageId }, sentEmail };
    };
    const restores = [
        installModule(require.resolve('../middleware/auth'), { authMiddleware: pass }),
        installModule(require.resolve('../middleware/permissions'), {
            requirePermission: () => pass,
            PERMISSIONS: { EMAIL_WRITE: 'email:write' },
        }),
        installModule(require.resolve('../services/replyService'), {
            sendReplyAndPersist: send('reply'),
            sendForwardAndPersist: send('forward'),
        }),
        installModule(require.resolve('../services/replySuggestions/outcome'), {
            createOutcomeService: () => ({
                validateForReply: async () => null,
                recordReply: async () => {},
            }),
        }),
        installModule(require.resolve('../services/mailAccountLifecycleService'), {
            MailAccountLifecycleError,
            findOperationalEmailByPk: async id => {
                calls.loaded.push(id);
                return originalEmail;
            },
        }),
        installModule(require.resolve('../routes/api/shared'), { requireMutableOperationalEmail: pass }),
    ];
    const routePath = require.resolve('../routes/api/outbound');
    const previous = require.cache[routePath];
    delete require.cache[routePath];
    const router = require(routePath);
    t.after(() => {
        if (previous) require.cache[routePath] = previous;
        else delete require.cache[routePath];
        restores.reverse().forEach(restore => restore());
    });

    return {
        calls,
        sentEmail,
        async run(operation, body, headers = {}) {
            const handler = findRoute(router, 'post', `/emails/:id/${operation}`).route.stack.at(-1).handle;
            const res = {
                statusCode: 200,
                status(code) { this.statusCode = code; return this; },
                json(value) { this.body = value; return this; },
            };
            await handler({ params: { id: '12' }, user: { id: 7 }, headers, body }, res);
            return res;
        },
    };
}

test('forward rejects missing and blank recipients before loading mail or sending', async (t) => {
    const fixture = loadRoutes(t);
    for (const to of [undefined, null, '', ' \t\n ']) {
        const response = await fixture.run('forward', { to });
        assert.equal(response.statusCode, 400);
        assert.deepEqual(response.body, { error: '缺少收件人邮箱地址' });
    }
    assert.deepEqual(fixture.calls.loaded, []);
    assert.deepEqual(fixture.calls.forward, []);
});

test('forward trims recipients and passes the same intent key and actor to the shared send service', async (t) => {
    const fixture = loadRoutes(t);
    const key = '11111111-1111-4111-8111-111111111111';
    const response = await fixture.run('forward', {
        to: ' target@example.com ', message: 'Please review',
    }, { 'idempotency-key': key });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, {
        success: true, messageId: fixture.sentEmail.messageId, forwardedEmail: fixture.sentEmail,
    });
    assert.equal(fixture.calls.forward.length, 1);
    assert.equal(fixture.calls.forward[0].to, 'target@example.com');
    assert.equal(fixture.calls.forward[0].message, 'Please review');
    assert.equal(fixture.calls.forward[0].idempotencyKey, key);
    assert.equal(fixture.calls.forward[0].actorUserId, 7);
    assert.equal(fixture.calls.forward[0].source, 'forward_api');
});

test('reply and forward return typed in-progress, unknown, key-conflict, and invalid-key responses', async (t) => {
    for (const operation of ['reply', 'forward']) {
        for (const [code, status] of [
            [OUTBOUND_SEND_CODES.ACTIVE, 202],
            [OUTBOUND_SEND_CODES.UNKNOWN, 409],
            [OUTBOUND_SEND_CODES.KEY_REUSED, 409],
            [OUTBOUND_SEND_CODES.INVALID_IDEMPOTENCY_KEY, 400],
        ]) {
            await t.test(`${operation}: ${code}`, async (t) => {
                const details = code === OUTBOUND_SEND_CODES.ACTIVE
                    ? { status: 'sending', retryAfterMs: 1000 } : null;
                const fixture = loadRoutes(t, { sendError: new OutboundSendError(code, '发送状态', status, details) });
                const response = await fixture.run(operation, { to: 'target@example.com', content: 'Reply' });
                assert.equal(response.statusCode, status);
                assert.deepEqual(response.body, {
                    error: '发送状态', code, ...(details ? { details } : {}),
                });
                assert.equal(fixture.calls[operation].length, 1);
                assert.equal(Object.hasOwn(response.body, 'success'), false);
            });
        }
    }
});

test('invalid reply attachments return a bounded 400 response without a success payload', async (t) => {
    const fixture = loadRoutes(t, { sendError: new AttachmentValidationError('附件资源无效') });
    const response = await fixture.run('reply', { content: 'Reply', attachments: [{}] });
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.body, { error: '附件资源无效' });
});

test('reply and forward stop before the send service when mail or its account is missing', async (t) => {
    for (const operation of ['reply', 'forward']) {
        for (const originalEmail of [null, { id: 12 }]) {
            await t.test(`${operation}: ${originalEmail ? 'account' : 'email'}`, async (t) => {
                const fixture = loadRoutes(t, { originalEmail });
                const response = await fixture.run(operation, { to: 'target@example.com', content: 'Reply' });
                assert.equal(response.statusCode, 404);
                assert.deepEqual(fixture.calls[operation], []);
            });
        }
    }
});

test('non-string forward recipients return a bounded 400 before the send service', async (t) => {
    const fixture = loadRoutes(t);
    for (const to of [123, ['target@example.com'], { address: 'target@example.com' }]) {
        const response = await fixture.run('forward', { to });
        assert.equal(response.statusCode, 400);
        assert.deepEqual(response.body, { error: '收件人邮箱地址格式无效' });
    }
    assert.deepEqual(fixture.calls.loaded, []);
    assert.deepEqual(fixture.calls.forward, []);
});
