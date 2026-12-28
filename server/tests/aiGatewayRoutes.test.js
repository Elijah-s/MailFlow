const test = require('node:test');
const assert = require('node:assert/strict');

const aiRoutes = require('../routes/ai');
const { findRoute } = require('./helpers/routeStack');
const models = require('../models');
const translationService = require('../services/translationService');
const workloadScheduler = require('../services/workloadScheduler');
const { AiProviderBusyError } = require('../services/aiProviderGateway');

function findPostHandler(path) {
    const layer = findRoute(aiRoutes, 'post', path);
    assert.ok(layer, `POST ${path} should be registered`);
    return layer.route.stack.at(-1).handle;
}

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

test('POST /translate returns 503 busy payload when translation admission is saturated', async () => {
    const handler = findPostHandler('/translate');
    const originalTranslateEmail = translationService.translateEmail;

    translationService.translateEmail = async () => {
        throw new AiProviderBusyError({
            feature: 'translation_manual',
            lane: 'customer_foreground',
            reason: 'busy',
        });
    };

    try {
        const req = {
            body: { text: 'hello', force: false, simple: false },
        };
        const res = createResponse();

        await handler(req, res);

        assert.equal(res.statusCode, 503);
        assert.deepEqual(res.body, {
            error: 'AI provider is busy',
            code: 'AI_PROVIDER_BUSY',
            retryable: true,
        });
    } finally {
        translationService.translateEmail = originalTranslateEmail;
    }
});

test('POST /ai/smart-polish-stream emits SSE error event when gateway is busy', async () => {
    const handler = findPostHandler('/ai/smart-polish-stream');
    const originalResolveCandidates = workloadScheduler.resolveConfiguredFeatureCandidates;
    const originalRunFeature = workloadScheduler.runFeature;
    const originalFindByPk = models.Email.findByPk;
    const writes = [];

    workloadScheduler.resolveConfiguredFeatureCandidates = () => ([
        { provider: { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com', models: ['m1'], isActive: true }, model: 'm1' },
    ]);
    workloadScheduler.runFeature = async () => {
        throw new AiProviderBusyError({
            feature: 'smart_polish_stream',
            lane: 'customer_foreground',
            reason: 'busy',
        });
    };
    models.Email.findByPk = async () => ({
        id: 11,
        accountId: 7,
        from: 'u@example.com',
        fromName: 'User',
        subject: 'subj',
        body: 'body',
        MailAccount: {
            id: 7,
            email: 'support@example.com',
            removedAt: null,
            aiReplySignatureName: null,
        },
    });

    try {
        const req = {
            body: {
                text: 'hello',
                emailId: 11,
            },
            ip: '127.0.0.1',
        };
        const res = {
            statusCode: 200,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(payload) {
                this.body = payload;
                return this;
            },
            setHeader() {},
            flushHeaders() {},
            write(chunk) {
                writes.push(String(chunk));
            },
            end() {},
        };

        await handler(req, res);

        const output = writes.join('');
        assert.match(output, /event: error/);
        assert.match(output, /AI_PROVIDER_BUSY/);
    } finally {
        workloadScheduler.resolveConfiguredFeatureCandidates = originalResolveCandidates;
        workloadScheduler.runFeature = originalRunFeature;
        models.Email.findByPk = originalFindByPk;
    }
});
