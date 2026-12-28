const test = require('node:test');
const assert = require('node:assert/strict');

const externalRoutes = require('../routes/external');
const replyFaqRoutes = require('../routes/replyFaqs');
const analyticsRoutes = require('../routes/analytics');
const aiRoutes = require('../routes/ai');
const { findRoute } = require('./helpers/routeStack');
const models = require('../models');
const qualityReviewService = require('../services/qualityReviewService');

function stubMethod(object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    return () => {
        object[key] = original;
    };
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
        set() {
            return this;
        },
    };
}

function findRouteHandler(router, method, path) {
    const layer = findRoute(router, method, path);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack.at(-1).handle;
}

test('external email-check returns ACCOUNT_REMOVED and does not create quality-review work', async () => {
    const handler = findRouteHandler(externalRoutes, 'get', '/email-check');
    const logRows = [];
    let qualityReviewCalls = 0;
    const restoreAccount = stubMethod(models.MailAccount, 'findOne', async () => ({
        id: 1,
        email: 'removed@example.com',
        externalCode: 'SUPPORT',
        removedAt: new Date('2026-07-25T00:00:00Z'),
    }));
    const restoreLog = stubMethod(models.ExternalApiLog, 'create', async row => {
        logRows.push(row);
        return { id: logRows.length, ...row };
    });
    const restoreEmailFindAll = stubMethod(models.Email, 'findAll', async () => {
        throw new Error('Email.findAll should not run for removed accounts');
    });
    const restoreQuality = stubMethod(qualityReviewService, 'createFromExternalEmailCheck', async () => {
        qualityReviewCalls += 1;
        throw new Error('quality review should not be created for removed accounts');
    });

    try {
        const req = {
            headers: {},
            query: { email: 'customer@example.com', businessLine: 'SUPPORT' },
            path: '/email-check',
            ip: '127.0.0.1',
            apiKeyRecord: { id: 5, accountId: 1 },
        };
        const res = createResponse();

        await handler(req, res);

        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'ACCOUNT_REMOVED');
        assert.equal(logRows.length, 1);
        assert.equal(logRows[0].success, false);
        assert.equal(logRows[0].errorMessage, 'ACCOUNT_REMOVED');
        assert.equal(qualityReviewCalls, 0);
    } finally {
        restoreAccount();
        restoreLog();
        restoreEmailFindAll();
        restoreQuality();
    }
});

test('external email-check keeps API key scope denial before removed-account status', async () => {
    const handler = findRouteHandler(externalRoutes, 'get', '/email-check');
    const logRows = [];
    const restoreAccount = stubMethod(models.MailAccount, 'findOne', async () => ({
        id: 1,
        email: 'removed@example.com',
        externalCode: 'SUPPORT',
        removedAt: new Date('2026-07-25T00:00:00Z'),
    }));
    const restoreLog = stubMethod(models.ExternalApiLog, 'create', async row => {
        logRows.push(row);
        return { id: logRows.length, ...row };
    });

    try {
        const req = {
            headers: {},
            query: { email: 'customer@example.com', businessLine: 'SUPPORT' },
            path: '/email-check',
            ip: '127.0.0.1',
            apiKeyRecord: { id: 5, accountId: 999 },
        };
        const res = createResponse();

        await handler(req, res);

        assert.equal(res.statusCode, 403);
        assert.equal(res.body.error, 'API Key has no access to this businessLine');
        assert.equal(logRows.length, 1);
        assert.match(logRows[0].errorMessage, /not allowed/);
    } finally {
        restoreAccount();
        restoreLog();
    }
});


test('reply FAQ available route rejects removed-account email before listing FAQs', async () => {
    const handler = findRouteHandler(replyFaqRoutes, 'get', '/reply-faqs/available');
    let faqQueries = 0;
    const restoreEmail = stubMethod(models.Email, 'findByPk', async () => ({
        id: 10,
        accountId: 2,
        MailAccount: {
            id: 2,
            email: 'removed@example.com',
            externalCode: 'BILLING',
            removedAt: new Date('2026-07-25T00:00:00Z'),
        },
    }));
    const restoreFaqs = stubMethod(models.ReplyFaq, 'findAll', async () => {
        faqQueries += 1;
        return [];
    });

    try {
        const req = { query: { emailId: '10' }, user: { id: 1 } };
        const res = createResponse();

        await handler(req, res);

        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'ACCOUNT_REMOVED');
        assert.equal(faqQueries, 0);
    } finally {
        restoreEmail();
        restoreFaqs();
    }
});

test('analytics save-report rejects removed accounts before creating or updating reports', async () => {
    const handler = findRouteHandler(analyticsRoutes, 'post', '/save-report');
    let reportWrites = 0;
    const restoreAccount = stubMethod(models.MailAccount, 'findByPk', async () => ({
        id: 3,
        email: 'removed@example.com',
        externalCode: 'DOCS',
        removedAt: new Date('2026-07-25T00:00:00Z'),
    }));
    const restoreFindReport = stubMethod(models.AnalyticsReport, 'findOne', async () => {
        reportWrites += 1;
        return null;
    });
    const restoreCreateReport = stubMethod(models.AnalyticsReport, 'create', async () => {
        reportWrites += 1;
        return {};
    });

    try {
        const req = {
            user: { id: 1 },
            body: {
                accountId: 3,
                dateRangeStart: '2026-07-20',
                dateRangeEnd: '2026-07-26',
                reportData: {},
                analysis: 'analysis',
            },
        };
        const res = createResponse();

        await handler(req, res);

        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'ACCOUNT_REMOVED');
        assert.equal(reportWrites, 0);
    } finally {
        restoreAccount();
        restoreFindReport();
        restoreCreateReport();
    }
});

test('AI translation cache route rejects removed-account email before reading cache', async () => {
    const handler = findRouteHandler(aiRoutes, 'get', '/translate/cache/:emailId');
    let cacheReads = 0;
    const restoreEmail = stubMethod(models.Email, 'findByPk', async () => ({
        id: 20,
        subject: 'Subject',
        body: 'Body',
        MailAccount: {
            id: 9,
            removedAt: new Date('2026-07-25T00:00:00Z'),
        },
    }));
    const restoreCache = stubMethod(models.TranslationCache, 'findOne', async () => {
        cacheReads += 1;
        return null;
    });

    try {
        const req = { params: { emailId: '20' } };
        const res = createResponse();

        await handler(req, res);

        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'ACCOUNT_REMOVED');
        assert.equal(cacheReads, 0);
    } finally {
        restoreEmail();
        restoreCache();
    }
});

test('AI translate route returns ACCOUNT_REMOVED before provider configuration errors', async () => {
    const handler = findRouteHandler(aiRoutes, 'post', '/translate');
    const restoreEmail = stubMethod(models.Email, 'findByPk', async () => ({
        id: 21,
        subject: 'Subject',
        body: 'Body',
        MailAccount: {
            id: 9,
            removedAt: new Date('2026-07-25T00:00:00Z'),
        },
    }));

    try {
        const req = {
            body: { emailId: 21, force: false, simple: false },
        };
        const res = createResponse();

        await handler(req, res);

        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'ACCOUNT_REMOVED');
    } finally {
        restoreEmail();
    }
});
