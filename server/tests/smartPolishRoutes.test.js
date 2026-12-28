const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const aiRoutes = require('../routes/ai');
const { findRoute } = require('./helpers/routeStack');
const workloadScheduler = require('../services/workloadScheduler');
const { EventEmitter } = require('node:events');

function routeLayer(path) {
    const layer = findRoute(aiRoutes, 'post', path);
    assert.ok(layer, `missing POST ${path}`);
    return layer.route;
}

function routeHandler(path) {
    return routeLayer(path).stack.at(-1).handle;
}

function responseRecorder() {
    return {
        statusCode: 200,
        body: null,
        headersFlushed: false,
        writes: [],
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        },
        setHeader() {},
        flushHeaders() {
            this.headersFlushed = true;
        },
        write(value) {
            this.writes.push(String(value));
        },
        end() {
            this.ended = true;
        },
    };
}

test('real smart-polish route disconnect aborts its shared provider and does not send a late JSON result', async () => {
    const request = Object.assign(new EventEmitter(), { body: { text: 'Chinese draft', emailId: 11 } });
    const response = Object.assign(new EventEmitter(), responseRecorder(), { writableEnded: false });
    let began, joined; const started = new Promise(resolve => { began = resolve; });
    const exit = new Promise(resolve => { joined = resolve; }); let providerSignal;
    const gateway = require('../services/aiProviderGateway'); gateway.reset();
    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => operationalEmail() },
        { target: models.MailAccount, key: 'findByPk', value: async () => operationalAccount() },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [providerCandidate()] },
        { target: global, key: 'fetch', value: async (_url, options) => {
            providerSignal = options.signal; began();
            await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
            await exit; throw options.signal.reason;
        } },
    ], async () => {
        const work = routeHandler('/ai/smart-polish')(request, response);
        await started; response.emit('close'); await new Promise(resolve => setImmediate(resolve));
        assert.equal(providerSignal.aborted, true); assert.equal(response.body, null);
        assert.equal(gateway.getGlobalCounts().total, 1);
        joined(); await work; assert.equal(response.body, null); assert.equal(gateway.getGlobalCounts().total, 0);
        assert.equal(response.listenerCount('close'), 0); assert.equal(request.listenerCount('aborted'), 0);
    });
    gateway.reset();
});

for (const path of ['/ai/smart-polish', '/ai/smart-polish-stream']) {
    test(`${path} disconnect during stored-context load never starts a provider or publishes a late response`, async () => {
        const request = Object.assign(new EventEmitter(), { body: { text: 'draft', emailId: 11 } });
        const response = Object.assign(new EventEmitter(), responseRecorder(), { writableEnded: false });
        let began, release; const started = new Promise(resolve => { began = resolve; });
        const loading = new Promise(resolve => { release = resolve; }); let calls = 0;
        await withStubs([
            { target: models.Email, key: 'findByPk', value: async () => { began(); await loading; return operationalEmail(); } },
            { target: models.MailAccount, key: 'findByPk', value: async () => operationalAccount() },
            { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [providerCandidate()] },
            { target: global, key: 'fetch', value: async () => { calls++; throw new Error('Disconnected request must not start provider'); } },
        ], async () => {
            const work = routeHandler(path)(request, response);
            try { await started; response.emit('close'); } finally { release(); }
            await work;
            assert.equal(calls, 0); assert.equal(response.body, null); assert.equal(response.headersFlushed, false);
            assert.deepEqual(response.writes, []);
            assert.equal(response.listenerCount('close'), 0); assert.equal(request.listenerCount('aborted'), 0);
        });
    });
}

function operationalEmail(signature = 'AlphaApp(AlphaBrand)') {
    const values = {
        id: 11,
        accountId: 7,
        from: 'customer@example.com',
        fromName: 'Stored Customer',
        subject: 'Stored subject',
        body: 'Stored original body',
        MailAccount: {
            id: 7,
            email: 'contact@alpha.example.com',
            removedAt: null,
            aiReplySignatureName: signature,
        },
    };
    return {
        ...values,
        get(field) {
            return values[field];
        },
    };
}

function operationalAccount(signature = 'AlphaApp(AlphaBrand)') {
    return operationalEmail(signature).MailAccount;
}

function providerCandidate() {
    return {
        provider: {
            id: 'provider-1',
            name: 'Provider 1',
            apiKey: 'secret',
            baseUrl: 'https://1.1.1.1',
            models: ['model-1'],
            isActive: true,
        },
        model: 'model-1',
    };
}

async function withStubs(stubs, callback) {
    const originals = stubs.map(({ target, key }) => ({ target, key, value: target[key] }));
    for (const { target, key, value } of stubs) target[key] = value;
    try {
        return await callback();
    } finally {
        for (const { target, key, value } of originals) target[key] = value;
    }
}

test('smart-polish route installs the runtime AI-assist permission guard', () => {
    const permissionMiddleware = routeLayer('/ai/smart-polish').stack[1].handle;
    const res = responseRecorder();
    let nextCalled = false;

    permissionMiddleware({
        user: {
            authorization: {
                state: 'ready',
                isRoot: false,
                effectivePermissionKeys: ['email:view'],
            },
        },
    }, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'AUTH_PERMISSION_DENIED');
});

test('stale smart-polish clients fail before database or SSE work', async () => {
    let databaseCalls = 0;
    const res = responseRecorder();

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => { databaseCalls += 1; } },
    ], async () => {
        await routeHandler('/ai/smart-polish-stream')({ body: { text: 'draft' } }, res);
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'CLIENT_REFRESH_REQUIRED');
    assert.equal(databaseCalls, 0);
    assert.equal(res.headersFlushed, false);
});

test('non-stream smart polish uses stored email context and configured terminal signature', async () => {
    const prompts = [];
    const res = responseRecorder();
    const candidate = providerCandidate();

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => operationalEmail() },
        { target: models.MailAccount, key: 'findByPk', value: async () => operationalAccount() },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [candidate] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => options.run({ ...candidate, usedFallback: false }),
        },
        {
            target: global,
            key: 'fetch',
            value: async (_url, options) => {
                prompts.push(JSON.parse(options.body).messages[0].content);
                return new Response(JSON.stringify({
                    choices: [{
                        message: {
                            content: [
                                '[DETECTED_LANGUAGE: English]',
                                '<<<REPLY>>>',
                                'Hello,',
                                '',
                                'We can help with this request.',
                                '',
                                'The Alpha Team',
                                '<<<ZH_REVIEW>>>',
                                '您好，我们可以协助处理。',
                                '',
                                'The Alpha Team',
                            ].join('\n'),
                        },
                    }],
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            },
        },
    ], async () => {
        await routeHandler('/ai/smart-polish')({
            body: {
                text: '请帮忙处理',
                emailId: 11,
                accountEmail: 'support@wrong.example',
                originalEmail: { fromName: 'Forged', subject: 'Forged', body: 'Forged' },
            },
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.match(prompts[0], /Stored Customer/);
    assert.match(prompts[0], /Stored subject/);
    assert.match(prompts[0], /Stored original body/);
    assert.match(prompts[0], /AlphaApp\(AlphaBrand\)/);
    assert.doesNotMatch(prompts[0], /Forged/);
    assert.match(res.body.polished, /We can help with this request\.\n\nAlphaApp\(AlphaBrand\)$/);
    assert.match(res.body.polishedChinese, /您好，我们可以协助处理。\n\nAlphaApp\(AlphaBrand\)$/);
});

test('smart polish preserves email-local-part greeting inference for Sequelize instances', async () => {
    const prompts = [];
    const res = responseRecorder();
    const candidate = providerCandidate();
    const email = models.Email.build({
        id: 11,
        accountId: 7,
        from: 'jane.doe@example.com',
        fromName: null,
        subject: 'Stored subject',
        body: 'Stored original body',
    }, { isNewRecord: false });
    email.MailAccount = operationalAccount();

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => email },
        { target: models.MailAccount, key: 'findByPk', value: async () => operationalAccount() },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [candidate] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => options.run({ ...candidate, usedFallback: false }),
        },
        {
            target: global,
            key: 'fetch',
            value: async (_url, options) => {
                prompts.push(JSON.parse(options.body).messages[0].content);
                return new Response(JSON.stringify({
                    choices: [{ message: { content: 'Hello Jane,\n\nWe can help.\n\nAlphaApp(AlphaBrand)' } }],
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            },
        },
    ], async () => {
        await routeHandler('/ai/smart-polish')({
            body: { text: '请帮忙处理', emailId: 11 },
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.match(prompts[0], /Customer greeting name: Jane/);
    assert.match(prompts[0], /Customer name confidence: medium/);
});

test('non-stream smart polish revalidates account lifecycle before provider work', async () => {
    const res = responseRecorder();
    const candidate = providerCandidate();
    let providerCalls = 0;

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => operationalEmail() },
        {
            target: models.MailAccount,
            key: 'findByPk',
            value: async () => ({ ...operationalAccount(), removedAt: new Date() }),
        },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [candidate] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => options.run({ ...candidate, usedFallback: false }),
        },
        {
            target: global,
            key: 'fetch',
            value: async () => {
                providerCalls += 1;
                throw new Error('provider must not be called');
            },
        },
    ], async () => {
        await routeHandler('/ai/smart-polish')({
            body: { text: 'draft', emailId: 11 },
        }, res);
    });

    assert.equal(providerCalls, 0);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
});

test('invalid stream output emits AI_INVALID_RESPONSE and never a successful done event', async () => {
    const res = responseRecorder();
    const candidate = providerCandidate();
    const streamPayload = JSON.stringify({
        choices: [{ delta: { content: '[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nThe Alpha Team' } }],
    });

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => operationalEmail() },
        { target: models.MailAccount, key: 'findByPk', value: async () => operationalAccount() },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [candidate] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => options.run({ ...candidate, usedFallback: false }),
        },
        {
            target: global,
            key: 'fetch',
            value: async () => new Response(`data: ${streamPayload}\n\ndata: [DONE]\n\n`, { status: 200 }),
        },
    ], async () => {
        await routeHandler('/ai/smart-polish-stream')({
            body: { text: 'draft', emailId: 11 },
            ip: '127.0.0.1',
        }, res);
    });

    const output = res.writes.join('');
    assert.equal(res.headersFlushed, true);
    assert.match(output, /event: error/);
    assert.match(output, /AI_INVALID_RESPONSE/);
    assert.doesNotMatch(output, /"done":true/);
});

test('stream smart polish revalidates account lifecycle before provider work', async () => {
    const res = responseRecorder();
    const candidate = providerCandidate();
    let providerCalls = 0;

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => operationalEmail() },
        {
            target: models.MailAccount,
            key: 'findByPk',
            value: async () => ({ ...operationalAccount(), removedAt: new Date() }),
        },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [candidate] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => options.run({ ...candidate, usedFallback: false }),
        },
        {
            target: global,
            key: 'fetch',
            value: async () => {
                providerCalls += 1;
                throw new Error('provider must not be called');
            },
        },
    ], async () => {
        await routeHandler('/ai/smart-polish-stream')({
            body: { text: 'draft', emailId: 11 },
            ip: '127.0.0.1',
        }, res);
    });

    const output = res.writes.join('');
    assert.equal(providerCalls, 0);
    assert.match(output, /event: error/);
    assert.match(output, /ACCOUNT_REMOVED/);
    assert.doesNotMatch(output, /"done":true/);
});

test('stream resets failed candidate chunks before emitting fallback output', async () => {
    const res = responseRecorder();
    const primary = providerCandidate();
    const fallback = {
        provider: { ...primary.provider, id: 'provider-2', name: 'Provider 2' },
        model: 'model-2',
    };
    const payloads = [
        '[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nThe Alpha Team',
        '[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nHello,\n\nWe can help.\n\nThe Alpha Team',
    ].map(content => JSON.stringify({ choices: [{ delta: { content } }] }));
    let fetchIndex = 0;
    const usageCalls = [];

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => operationalEmail() },
        { target: models.MailAccount, key: 'findByPk', value: async () => operationalAccount() },
        {
            target: require('../services/tokenUsageService'),
            key: 'logTokenUsage',
            value: async entry => usageCalls.push(require('../services/tokenUsageService').usageValues(entry)),
        },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [primary, fallback] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => {
                await assert.rejects(
                    options.run({ ...primary, usedFallback: false }),
                    error => error?.code === 'AI_INVALID_RESPONSE',
                );
                const result = await options.run({ ...fallback, usedFallback: true });
                return { ...result, usedFallback: true };
            },
        },
        {
            target: global,
            key: 'fetch',
            value: async () => {
                const payload = payloads[fetchIndex];
                fetchIndex += 1;
                return new Response(`data: ${payload}\n\ndata: [DONE]\n\n`, { status: 200 });
            },
        },
    ], async () => {
        await routeHandler('/ai/smart-polish-stream')({
            body: { text: 'draft', emailId: 11 },
            ip: '127.0.0.1',
        }, res);
    });

    const output = res.writes.join('');
    assert.equal((output.match(/"reset":true/g) || []).length, 2);
    assert.match(output, /"done":true/);
    assert.match(output, /AlphaApp\(AlphaBrand\)/);
    assert.match(output, /"usedFallback":true/);
    assert.deepEqual(usageCalls.map(call => call.providerId), ['provider-1', 'provider-2']);
    assert.deepEqual(usageCalls.map(call => call.usedFallback), [false, true]);
    assert.ok(usageCalls.every(call => call.emailId === 11 && call.totalTokens > 0));
});

test('POST /ai/smart-polish-stream strips Markdown in done payload and POST /polish cleans plain text', async () => {
    const res = responseRecorder();
    const provider = { id: 'p-1', name: 'Primary', baseUrl: 'https://1.1.1.1', apiKey: 'secret', isActive: true, models: ['m1'] };
    const streamPayload = JSON.stringify({
        choices: [{
            delta: {
                content: '[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\nUsa **Standard** o **Advanced**.\n\n**Team *VIP***\n<<<ZH_REVIEW>>>\n使用 **Studio (工作室) **。\n\nTeam *VIP*',
            },
            finish_reason: 'stop',
        }],
    });

    await withStubs([
        {
            target: models.Email,
            key: 'findByPk',
            value: async () => ({
                id: 12,
                accountId: 5,
                from: 'user@example.com',
                fromName: 'Luca',
                subject: 'Studio help',
                body: 'Come uso Studio?',
                MailAccount: { id: 5, email: 'contact@alpha.example.com', removedAt: null, aiReplySignatureName: 'Team *VIP*' },
            }),
        },
        {
            target: models.MailAccount,
            key: 'findByPk',
            value: async () => ({ id: 5, email: 'contact@alpha.example.com', isActive: true, removedAt: null, aiReplySignatureName: 'Team *VIP*' }),
        },
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [{ provider, model: 'm1' }] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => options.run({ provider, model: 'm1', usedFallback: false }),
        },
        {
            target: global,
            key: 'fetch',
            value: async () => new Response(`data: ${streamPayload}\n\ndata: [DONE]\n\n`, { status: 200 }),
        },
    ], async () => {
        await routeHandler('/ai/smart-polish-stream')({
            body: { text: '请使用 Studio', emailId: 12 },
            ip: '127.0.0.1',
        }, res);
    });

    const doneLine = res.writes
        .join('')
        .split('\n')
        .find(line => line.startsWith('data: ') && line.includes('"done":true'));
    assert.ok(doneLine, 'expected SSE done event');
    const doneEvent = JSON.parse(doneLine.slice(6));
    assert.equal(doneEvent.polished, 'Usa Standard o Advanced.\n\nTeam *VIP*');
    assert.equal(doneEvent.polishedChinese, '使用 Studio (工作室)。\n\nTeam *VIP*');

    // Legacy /polish route also strips Markdown
    const polishRes = responseRecorder();
    await withStubs([
        { target: workloadScheduler, key: 'resolveConfiguredFeatureCandidates', value: () => [{ provider, model: 'm1' }] },
        {
            target: workloadScheduler,
            key: 'runFeature',
            value: async (_feature, options) => options.run({ provider, model: 'm1', usedFallback: false }),
        },
        {
            target: global,
            key: 'fetch',
            value: async () => new Response(JSON.stringify({
                choices: [{ message: { content: 'Please open **Studio** and check **#12345**.' } }],
            }), { status: 200 }),
        },
    ], async () => {
        await routeHandler('/polish')({
            body: { text: 'open studio', style: 'professional' },
            ip: '127.0.0.1',
        }, polishRes);
    });

    assert.equal(polishRes.statusCode, 200);
    assert.equal(polishRes.body?.polished, 'Please open Studio and check #12345.');
});
