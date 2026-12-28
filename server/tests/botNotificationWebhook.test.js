const test = require('node:test');
const assert = require('node:assert/strict');

const {
    generateSign,
    renderNotificationText,
    renderTestNotificationText,
    validateWebhookUrl,
    sendTextWebhook,
    sanitizeProviderInfo,
} = require('../services/botNotification/webhookClient');

test('bot notification webhook signer matches HMAC-SHA256 vector', () => {
    assert.equal(
        generateSign('1784528880', 'test-signing-secret-example'),
        'Y3TL/ic3PiR16YdrZsGuBdOmFqE8YjziuOV89j6pTW0=',
    );
});

test('bot notification webhook URL validation enforces canonical HTTPS, SSRF rules, and optional host allowlist', () => {
    const valid = 'https://hooks.example.com/services/abc.DEF_012-~';
    assert.equal(validateWebhookUrl(valid).url, valid);

    // Optional host allowlist (exact & wildcard)
    assert.equal(validateWebhookUrl(valid, { allowedHosts: ['hooks.example.com'] }).url, valid);
    assert.equal(validateWebhookUrl(valid, { allowedHosts: ['*.example.com'] }).url, valid);
    assert.throws(
        () => validateWebhookUrl(valid, { allowedHosts: ['allowed.example.org'] }),
        /BOT_NOTIFICATION_INVALID_WEBHOOK/,
    );

    const invalidValues = [
        ' https://hooks.example.com/services/token',
        'http://hooks.example.com/services/token',
        'https://hooks.example.com:443/services/token',
        'https://user@hooks.example.com/services/token',
        'https://HOOKS.EXAMPLE.COM/services/token',
        'https://hooks.example.com./services/token',
        'https://hooks.example.com/services/token#x',
        'https://localhost/services/token',
        'https://127.0.0.1/services/token',
        'https://169.254.169.254/latest/meta-data',
        'https://10.0.0.5/services/token',
    ];

    for (const value of invalidValues) {
        assert.throws(() => validateWebhookUrl(value), /BOT_NOTIFICATION_INVALID_WEBHOOK/, value);
    }
});

test('bot notification text templates are fixed and bounded', () => {
    assert.equal(
        renderNotificationText({ businessLine: 'SUPPORT', count: 3 }),
        '【新邮件通知（每小时汇总）】\n业务线：SUPPORT\n邮件数量：3封',
    );
    assert.equal(
        renderTestNotificationText(),
        '【新邮件通知（测试）】\n业务线：TEST\n邮件数量：0封',
    );
    assert.throws(() => renderNotificationText({ businessLine: 'support', count: 1 }), /INVALID_BUSINESS_LINE/);
    assert.throws(() => renderNotificationText({ businessLine: 'SUPPORT', count: 0 }), /INVALID_NOTIFICATION_COUNT/);
});

test('sendTextWebhook posts signed JSON and supports both standard and generic 2xx receipts', async () => {
    const calls = [];
    const controller = new AbortController();
    const result = await sendTextWebhook({
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        signingSecret: 'secret',
        text: 'hello',
        now: new Date('2026-09-01T08:00:00.900Z'),
        signal: controller.signal,
        transport: async (request) => {
            calls.push(request);
            return { httpStatus: 200, bodyText: '{"code":200,"success":true,"info":"success"}' };
        },
    });

    assert.equal(result.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://hooks.example.com/webhook/token123');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['Content-Type'], 'application/json');
    assert.equal(calls[0].redirect, 'manual');
    assert.equal(calls[0].timeoutMs, 10000);
    assert.equal(calls[0].signal, controller.signal);
    const payload = JSON.parse(calls[0].body);
    assert.equal(payload.timestamp, '1788249600');
    assert.equal(payload.sign, generateSign('1788249600', 'secret'));
    assert.equal(payload.msg_type, 'text');
    assert.deepEqual(payload.content, { text: 'hello' });
    assert.equal(payload.text, 'hello');

    // Generic 2xx plain "ok" (e.g. Slack) and errcode=0 (WeCom/DingTalk) succeed
    const slackOk = await sendTextWebhook({
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        text: 'hello',
        transport: async () => ({ httpStatus: 200, bodyText: 'ok' }),
    });
    assert.equal(slackOk.success, true);

    const errcodeOk = await sendTextWebhook({
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        text: 'hello',
        transport: async () => ({ httpStatus: 200, bodyText: '{"errcode":0,"errmsg":"ok"}' }),
    });
    assert.equal(errcodeOk.success, true);

    const rejected = await sendTextWebhook({
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        signingSecret: 'secret',
        text: 'hello',
        transport: async () => ({ httpStatus: 200, bodyText: '{"code":601,"success":false,"info":"bad keyword"}' }),
    });
    assert.equal(rejected.success, false);
    assert.equal(rejected.retryable, false);
    assert.equal(rejected.errorCode, 'BOT_NOTIFICATION_PROVIDER_REJECTED');
});

test('provider info redaction removes credential-like values and webhook URLs', () => {
    const redacted = sanitizeProviderInfo(
        'failed https://hooks.example.com/webhook/token123 secret-value sign-value',
        ['https://hooks.example.com/webhook/token123', 'token123', 'secret-value', 'sign-value'],
    );

    assert.doesNotMatch(redacted, /token123|secret-value|sign-value/);
    assert.match(redacted, /\[redacted\]/);
});

test('webhook responses expose explicit outcomes and retry only known 429 rejection', async () => {
    const rateLimited = await sendTextWebhook({
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        signingSecret: 'secret',
        text: 'hello',
        transport: async () => ({ httpStatus: 429, bodyText: '{"code":429,"success":false,"info":"too many"}' }),
    });
    assert.equal(rateLimited.outcome, 'retryable_rejection');
    assert.equal(rateLimited.retryable, true);

    const serverError = await sendTextWebhook({
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        signingSecret: 'secret',
        text: 'hello',
        transport: async () => ({ httpStatus: 500, bodyText: 'maybe accepted upstream' }),
    });
    assert.equal(serverError.outcome, 'unknown');
    assert.equal(serverError.retryable, false);

    const timeout = await sendTextWebhook({
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        signingSecret: 'secret',
        text: 'hello',
        transport: async () => {
            const error = new Error('timeout');
            error.name = 'AbortError';
            throw error;
        },
    });
    assert.equal(timeout.outcome, 'unknown');
    assert.equal(timeout.retryable, false);
});

test('contradictory or rejected provider receipts are handled deterministically', async () => {
    const baseRequest = {
        webhookUrl: 'https://hooks.example.com/webhook/token123',
        signingSecret: 'secret',
        text: 'hello',
    };

    const contradictory429 = await sendTextWebhook({
        ...baseRequest,
        transport: async () => ({ httpStatus: 429, bodyText: '{"code":429,"success":true,"info":"accepted?"}' }),
    });
    assert.equal(contradictory429.outcome, 'unknown');
    assert.equal(contradictory429.retryable, false);
    assert.equal(contradictory429.errorCode, 'BOT_NOTIFICATION_PROVIDER_UNKNOWN');

    const explicitRejection = await sendTextWebhook({
        ...baseRequest,
        transport: async () => ({ httpStatus: 200, bodyText: '{"code":601,"success":false,"info":"bad keyword"}' }),
    });
    assert.equal(explicitRejection.outcome, 'permanent_rejection');
    assert.equal(explicitRejection.errorCode, 'BOT_NOTIFICATION_PROVIDER_REJECTED');

    const errcodeRejection = await sendTextWebhook({
        ...baseRequest,
        transport: async () => ({ httpStatus: 200, bodyText: '{"errcode":310000,"errmsg":"sign not match"}' }),
    });
    assert.equal(errcodeRejection.outcome, 'permanent_rejection');
    assert.equal(errcodeRejection.errorCode, 'BOT_NOTIFICATION_PROVIDER_REJECTED');
});
