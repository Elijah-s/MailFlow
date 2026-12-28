'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleParser } = require('mailparser');
const {
    stripHtmlForTranslation,
    stripHtmlForPreview,
    normalizePlainPreview,
    stripHtmlLegacy,
} = require('../utils/htmlText');
const {
    getTranslationInput,
    getLegacyPreEntityFixTranslationInput,
} = require('../utils/translationText');
const {
    buildTranslationCacheKey,
    hashTranslationText,
    isValidTranslationPayload,
    isMatchingActiveJob,
    resolveUsableTranslation,
} = require('../utils/translationReuse');
const models = require('../models');
const translationService = require('../services/translationService');
const translationJobs = require('../services/translationJobs');
const translationPreloader = require('../services/translationPreloader');
const emailSender = require('../services/emailSender');
const imapParsingMethods = require('../services/imapSync/parsingMethods');

function mockMethod(t, target, key, impl) {
    const original = target[key];
    target[key] = impl;
    t.after(() => {
        target[key] = original;
    });
}

// =====================================================================
// 1. Shared cross-layer HTML extraction fixture table (must match frontend)
// =====================================================================

const SHARED_HTML_FIXTURES = [
    {
        name: 'HTML5 Cyrillic named entities',
        html: '<p>&Ecy;&tcy;&ocy; &pcy;&rcy;&icy;&mcy;&iecy;&rcy;</p>',
        expected: 'Это пример',
    },
    {
        name: 'Single-pass decoding prevents double-decoding literal entities',
        html: '<p>&Ecy; &amp;Ecy; &amp;#1088; &amp;lt;tag&amp;gt;</p>',
        expected: 'Э &Ecy; &#1088; &lt;tag&gt;',
    },
    {
        name: 'Hex and astral decimal numeric entities',
        html: '<p>&#x41F;&#x440;&#x438;&#x432;&#x435;&#x442; &#128512;</p>',
        expected: 'Привет 😀',
    },
    {
        name: 'Math angle brackets preserved like browser DOMParser',
        html: '<p>a < 3 and b > 5</p>',
        expected: 'a < 3 and b > 5',
    },
    {
        name: 'Split entity across inline tags is not merged',
        html: '<p>&E<span></span>cy;</p>',
        expected: '&Ecy;',
    },
    {
        name: 'Head/title/script/style/noscript/template skipped (image-only HTML)',
        html: '<html><head><title>Notice</title><style>.a{color:red}</style></head><body><img src="https://example.com/a.png"/><script>alert(1)</script><noscript>js</noscript><template>tpl</template></body></html>',
        expected: '',
    },
    {
        name: 'Inline body title tag skipped just like browser helper',
        html: '<p>Hello</p><title>Hidden</title><p>World</p>',
        expected: 'Hello\nWorld',
    },
    {
        name: 'Table cells separated with spaces and rows with newlines',
        html: '<table><tr><td>Refund $10</td><td>remaining</td></tr><tr><td>Order</td><td>#42</td></tr></table>',
        expected: 'Refund $10 remaining\nOrder #42',
    },
    {
        name: 'Break and horizontal rule create line breaks',
        html: 'Line 1<br/>Line 2<hr>Line 3',
        expected: 'Line 1\nLine 2\nLine 3',
    },
    {
        name: 'Table caption (closed and unclosed) emits newline consistently',
        html: '<table><caption>Caption</caption><tr><td>A</td><td>B</td></tr></table>',
        expected: 'Caption\nA B',
    },
    {
        name: 'Unclosed table caption matches browser HTML5 implicit close',
        html: '<table><caption>Caption<tr><td>A</td><td>B</td></tr></table>',
        expected: 'Caption\nA B',
    },
];

test('stripHtmlForTranslation matches shared cross-layer HTML fixture table', () => {
    for (const fixture of SHARED_HTML_FIXTURES) {
        assert.equal(stripHtmlForTranslation(fixture.html), fixture.expected, fixture.name);
    }
});

test('stripHtmlForPreview keeps single-line preview semantics while decoding HTML5 entities', () => {
    assert.equal(
        stripHtmlForPreview('<head><title>Ignored</title></head><body><p>&Ecy;&tcy;&ocy;</p><p>&pcy;&rcy;&icy;&mcy;&iecy;&rcy;</p></body>'),
        'Это пример',
    );
    assert.equal(normalizePlainPreview('  a < 3\n\tand &Ecy;  '), 'a < 3 and &Ecy;');
});

test('plain-text email bypasses HTML parsing in translation input and IMAP parseRawEmailPayload', async () => {
    const rawMime = [
        'From: Customer <user@example.com>',
        'To: Support <support@example.com>',
        'Subject: Math and literal entity',
        'Message-ID: <plain-test-1@example.com>',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'a < 3 and b > 5 literal &Ecy; text',
    ].join('\r\n');

    const parsed = await simpleParser(rawMime);
    assert.equal(parsed.html, false);
    assert.ok(parsed.textAsHtml);

    const payload = await imapParsingMethods.parseRawEmailPayload.call(
        {
            buildGeneratedMessageId: () => 'gen-1',
        },
        {
            raw: Buffer.from(rawMime, 'utf8'),
            account: { id: 1, email: 'support@example.com' },
            folder: 'INBOX',
            imapUid: 10,
            identity: null,
        },
    );

    assert.equal(payload.preview, 'a < 3 and b > 5 literal &Ecy; text');
    // Even with textAsHtml stored as htmlBody, single-pass htmlparser2 restores plain text identically
    assert.equal(
        getTranslationInput({ body: payload.body, htmlBody: payload.htmlBody }),
        'a < 3 and b > 5 literal &Ecy; text',
    );
    // When htmlBody is null, plain text is never HTML-parsed
    assert.equal(
        getTranslationInput({ body: 'a < 3 and b > 5 literal &Ecy; text', htmlBody: null }),
        'a < 3 and b > 5 literal &Ecy; text',
    );
});

// =====================================================================
// 2. Strict Entity-Only Historical Cache Healing & Counterexamples
// =====================================================================

test('resolveUsableTranslation heals clean Russian HTML5 entity legacy cache without double-decoding', () => {
    const htmlBody = '<p>&Ecy;&tcy;&ocy; &pcy;&rcy;&icy;&mcy;&iecy;&rcy;</p><p>&Acy; &ecy;&tcy;&ocy; &scy;&iecy;&gcy;&ocy;&dcy;&ncy;&yacy;</p>';
    const email = { id: 1, htmlBody, body: '' };
    const currentText = getTranslationInput(email);
    const legacyText = getLegacyPreEntityFixTranslationInput(email);
    assert.equal(currentText, 'Это пример\nА это сегодня');
    assert.equal(legacyText, '&Ecy;&tcy;&ocy; &pcy;&rcy;&icy;&mcy;&iecy;&rcy;\n&Acy; &ecy;&tcy;&ocy; &scy;&iecy;&gcy;&ocy;&dcy;&ncy;&yacy;');

    const resolved = resolveUsableTranslation({
        email,
        type: 'body',
        targetLanguage: 'zh-CN',
        currentText,
        currentSourceHash: hashTranslationText(currentText),
        candidate: {
            targetLanguage: 'zh-CN',
            isStructured: true,
            sourceHash: hashTranslationText(legacyText),
            translation: JSON.stringify([
                { original: '&Ecy;&tcy;&ocy; &pcy;&rcy;&icy;&mcy;&iecy;&rcy;', translated: '这是一个示例' },
                { original: '&Acy; &ecy;&tcy;&ocy; &scy;&iecy;&gcy;&ocy;&dcy;&ncy;&yacy;', translated: '这是今天的' },
            ]),
        },
    });

    assert.equal(resolved.usable, true);
    assert.equal(resolved.mode, 'healed');
    assert.deepEqual(resolved.translation, [
        { original: 'Это пример', translated: '这是一个示例' },
        { original: 'А это сегодня', translated: '这是今天的' },
    ]);
});

test('resolveUsableTranslation rejects ALL unsafe legacy diff counterexamples', () => {
    const counterexamples = [
        {
            name: 'literal entity collision (&Ecy; &amp;Ecy;)',
            htmlBody: '<p>&Ecy; &amp;Ecy;</p>',
        },
        {
            name: 'legacy over-decoded entity (&amp;#1088; &Ecy;)',
            htmlBody: '<p>&amp;#1088; &Ecy;</p>',
        },
        {
            name: 'astral surrogate corruption (&#128512;)',
            htmlBody: '<p>&#128512; &Ecy;</p>',
        },
        {
            name: 'adjacent table cell spacing diff',
            htmlBody: '<table><tr><td>Refund $1</td><td>0 remaining &Ecy;</td></tr></table>',
        },
        {
            name: 'math angle brackets dropped by legacy regex',
            htmlBody: '<p>Refund < 3 and amount > 5 &Ecy;</p>',
        },
        {
            name: 'long Russian line dropped by 2000-char limit before decode',
            htmlBody: `<p>${'&Ecy;'.repeat(410)}</p><p>End</p>`,
        },
    ];

    for (const item of counterexamples) {
        const email = { id: 2, htmlBody: item.htmlBody, body: '' };
        const currentText = getTranslationInput(email);
        const legacyText = getLegacyPreEntityFixTranslationInput(email);
        const candidate = {
            targetLanguage: 'zh-CN',
            isStructured: true,
            sourceHash: hashTranslationText(legacyText),
            translation: JSON.stringify([{ original: legacyText, translated: '旧译文' }]),
        };

        const resolved = resolveUsableTranslation({
            email,
            type: 'body',
            targetLanguage: 'zh-CN',
            currentText,
            currentSourceHash: hashTranslationText(currentText),
            candidate,
        });
        assert.equal(resolved.usable, false, `Must reject counterexample: ${item.name}`);
    }

    // Also reject when translated column itself still contains unresolved entities
    const rusEmail = { id: 3, htmlBody: '<p>&Ecy;&tcy;&ocy;</p>', body: '' };
    const rusCurrent = getTranslationInput(rusEmail);
    const rusLegacy = stripHtmlLegacy(rusEmail.htmlBody);
    const garbledTranslated = resolveUsableTranslation({
        email: rusEmail,
        type: 'body',
        targetLanguage: 'zh-CN',
        currentText: rusCurrent,
        currentSourceHash: hashTranslationText(rusCurrent),
        candidate: {
            targetLanguage: 'zh-CN',
            isStructured: true,
            sourceHash: hashTranslationText(rusLegacy),
            translation: JSON.stringify([{ original: rusLegacy, translated: '测试 &Ecy; 乱码' }]),
        },
    });
    assert.equal(garbledTranslated.usable, false);
});

// =====================================================================
// 3. Cache Key Separation, Write/Read Symmetry & Unified Active Job Rule
// =====================================================================

test('buildTranslationCacheKey separates subject and body keys and isValidTranslationPayload validates symmetrically', () => {
    const hash = hashTranslationText('Same text');
    const bodyKey = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: hash, type: 'body' });
    const subjectKey = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: hash, type: 'subject' });
    assert.notEqual(bodyKey, subjectKey);

    assert.equal(isValidTranslationPayload([], { isStructured: true }), false);
    assert.equal(isValidTranslationPayload([{ original: 'hi', translated: '' }], { isStructured: true }), false);
    assert.equal(isValidTranslationPayload([{ original: 'hi', translated: '[Translation Error: timeout]' }], { isStructured: true }), false);
    assert.equal(isValidTranslationPayload([{ original: 'hi', translated: '你好' }], { isStructured: true }), true);
    assert.equal(isValidTranslationPayload('[Translation Error: fail]', { isStructured: false }), false);
    assert.equal(isValidTranslationPayload('', { isStructured: false }), false);
    assert.equal(isValidTranslationPayload('主题译文', { isStructured: false }), true);

    // Numeric / boolean simple translations round-trip symmetrically through parseCachedTranslation
    const { parseCachedTranslation } = require('../utils/translationText');
    assert.equal(parseCachedTranslation('12345'), '12345');
    assert.equal(parseCachedTranslation('true'), 'true');
    assert.equal(parseCachedTranslation('null'), 'null');
    const numericSubjectResolved = resolveUsableTranslation({
        type: 'subject',
        targetLanguage: 'zh-CN',
        currentText: '12345',
        currentSourceHash: hashTranslationText('12345'),
        candidate: {
            targetLanguage: 'zh-CN',
            isStructured: false,
            sourceHash: hashTranslationText('12345'),
            translation: '12345',
        },
    });
    assert.equal(numericSubjectResolved.usable, true);
    assert.equal(numericSubjectResolved.translation, '12345');
});

test('isMatchingActiveJob rejects simple:true / isStructured:false body jobs on BOTH exact-hash and null-hash branches', () => {
    const hash = hashTranslationText('hello');
    assert.equal(isMatchingActiveJob(
        { type: 'body', status: 'running', simple: true, isStructured: false, targetLanguage: 'zh-CN', sourceHash: hash },
        { type: 'body', targetLanguage: 'zh-CN', sourceHash: hash },
    ), false);
    assert.equal(isMatchingActiveJob(
        { type: 'body', status: 'queued', simple: true, isStructured: null, targetLanguage: 'zh-CN', sourceHash: null },
        { type: 'body', targetLanguage: 'zh-CN', sourceHash: hash },
    ), false);
    assert.equal(isMatchingActiveJob(
        { type: 'body', status: 'queued', simple: false, isStructured: true, targetLanguage: 'zh-CN', sourceHash: hash },
        { type: 'body', targetLanguage: 'zh-CN', sourceHash: hash },
    ), true);
    assert.equal(isMatchingActiveJob(
        { type: 'body', status: 'running', simple: false, isStructured: null, targetLanguage: null, sourceHash: null },
        { type: 'body', targetLanguage: 'zh-CN', sourceHash: hash },
    ), true);
});

// =====================================================================
// 4. Jobs, Preloader & Forward Token Stripping Integration Tests
// =====================================================================

test('enqueueEmailTranslation skips stale succeeded job and old empty-body failure after backfill', async (t) => {
    const email = {
        id: 501,
        accountId: 1,
        subject: 'Help',
        body: '',
        htmlBody: '<p>&Ecy; &amp;Ecy;</p>',
    };
    const expectedText = getTranslationInput(email);
    const expectedHash = hashTranslationText(expectedText);
    const createdPayloads = [];

    mockMethod(t, translationService._internal, 'loadOperationalEmailForTranslation', async () => email);
    mockMethod(t, translationService, 'getTargetLanguage', () => 'zh-CN');
    mockMethod(t, models.TranslationJob, 'findAll', async (query) => {
        if (query?.where?.status === 'succeeded') {
            return [{
                id: 9,
                emailId: 501,
                type: 'body',
                status: 'succeeded',
                isStructured: true,
                targetLanguage: 'zh-CN',
                sourceHash: hashTranslationText('&Ecy; &Ecy;'),
                translation: JSON.stringify([{ original: '&Ecy; &Ecy;', translated: '旧译文' }]),
            }];
        }
        return [];
    });
    mockMethod(t, models.TranslationJob, 'findOne', async () => ({
        id: 8,
        emailId: 501,
        type: 'body',
        status: 'failed',
        error: '邮件没有可翻译的内容',
    }));
    mockMethod(t, models.TranslationJob, 'create', async (data) => {
        createdPayloads.push(data);
        return { id: 99, ...data };
    });

    const job = await translationJobs.enqueueEmailTranslation(501, { type: 'body', simple: true, force: false });
    assert.equal(job.id, 99);
    assert.equal(createdPayloads.length, 1);
    assert.equal(createdPayloads[0].simple, false);
    assert.equal(createdPayloads[0].isStructured, true);
    assert.equal(createdPayloads[0].targetLanguage, 'zh-CN');
    assert.equal(createdPayloads[0].sourceHash, expectedHash);
});

test('translationPreloader re-enqueues corrupt exact-hash historical cache instead of permanently skipping', async (t) => {
    const email = {
        id: 601,
        subject: 'Hello',
        body: 'Need help',
        htmlBody: null,
        folder: 'INBOX',
        direction: 'incoming',
        receivedAt: new Date(),
    };
    const bodyHash = hashTranslationText('Need help');
    const subjectHash = hashTranslationText('Hello');

    mockMethod(t, translationService, 'getTargetLanguage', () => 'zh-CN');
    mockMethod(t, models.Email, 'findAll', async () => [email]);
    mockMethod(t, models.TranslationCache, 'findAll', async (query) => {
        if (query?.where?.id) {
            return [{
                id: 11,
                emailId: 601,
                isStructured: true,
                targetLanguage: 'zh-CN',
                sourceHash: bodyHash,
                expiresAt: null,
                translation: '[]', // empty array -> invalid payload!
            }, {
                id: 12,
                emailId: 601,
                isStructured: false,
                targetLanguage: 'zh-CN',
                sourceHash: subjectHash,
                expiresAt: null,
                translation: '你好',
            }];
        }
        return [{
            id: 11,
            emailId: 601,
            isStructured: true,
            targetLanguage: 'zh-CN',
            sourceHash: bodyHash,
            expiresAt: null,
        }, {
            id: 12,
            emailId: 601,
            isStructured: false,
            targetLanguage: 'zh-CN',
            sourceHash: subjectHash,
            expiresAt: null,
        }];
    });
    mockMethod(t, models.TranslationJob, 'findAll', async () => []);

    const items = await translationPreloader._internal.getEmailsToTranslate(1);
    assert.equal(items.length, 1);
    assert.equal(items[0].needsBody, true);
    assert.equal(items[0].needsSubject, false);
});

test('emailSender.formatForwardedEmail strips internal scoped tokens while preserving legitimate external /uploads/ query params', () => {
    const originalEmail = {
        fromName: 'Alice',
        from: 'alice@example.com',
        to: 'support@example.com',
        subject: 'Invoice',
        receivedAt: '2026-12-17T08:00:00Z',
        htmlBody:
            '<p><a href="/uploads/file1.pdf?access_token=secret-1">File1</a></p>'
            + '<p><img src="https://mail.example.com/api/uploads/pic1.png?access_token=secret-2&amp;disposition=inline"></p>'
            + '<p><a href="https://cdn.example.com/uploads/public.pdf?download=1&amp;version=2">Public</a></p>'
            + '<p><img src="/api/emails/42/remote-image?u=https%3A%2F%2Fcdn.example.com%2Fa.png&amp;access_token=secret-3"></p>',
    };
    const userMessage =
        '<p>FYI <a href="/api/uploads/msg.png?access_token=secret-4">Img</a> '
        + '<img src="/uploads/msg2.png?access_token=secret-5"></p>';

    const finalHtml = emailSender.formatForwardedEmail(originalEmail, userMessage);

    assert.ok(!finalHtml.includes('access_token'), 'No access_token may remain in forwarded HTML');
    assert.ok(finalHtml.includes('href="/uploads/file1.pdf"'));
    assert.ok(finalHtml.includes('src="https://mail.example.com/api/uploads/pic1.png"'));
    assert.ok(finalHtml.includes('href="https://cdn.example.com/uploads/public.pdf?download=1&amp;version=2"'));
    assert.ok(finalHtml.includes('src="https://cdn.example.com/a.png"'));
    assert.ok(finalHtml.includes('href="/api/uploads/msg.png"'));
    assert.ok(finalHtml.includes('src="/uploads/msg2.png"'));
});

// =====================================================================
// 5. Express Route Tests: /translate/cache/:emailId, /translate/jobs/:jobId, /translate/jobs/by-email/:emailId
// =====================================================================

const translationRouter = require('../routes/ai/translation');
const aiConfigModule = require('../routes/ai/config');

function getRouteHandler(method, routePath) {
    const layer = translationRouter.stack.find(
        item => item.route?.path === routePath && item.route.methods[method],
    );
    assert.ok(layer, `${method.toUpperCase()} ${routePath} should exist`);
    // Final handler in the route stack (after auth/permission/limiter middleware)
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createMockRes() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        set(key, val) {
            this.headers[key] = val;
            return this;
        },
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

test('GET /translate/cache/:emailId heals legacy Russian entity cache and does NOT fall back blindly to mismatched rows', async (t) => {
    const handler = getRouteHandler('get', '/translate/cache/:emailId');
    const rusEmail = {
        id: 701,
        accountId: 1,
        subject: 'Help',
        body: '',
        htmlBody: '<p>&Ecy;&tcy;&ocy; &pcy;&rcy;&icy;&mcy;&iecy;&rcy;</p>',
        MailAccount: { id: 1, isActive: true, lifecycleState: 'active' },
    };
    const legacyText = getLegacyPreEntityFixTranslationInput(rusEmail);
    const legacyHash = hashTranslationText(legacyText);
    const legacyKey = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: legacyHash, type: 'body' });

    mockMethod(t, aiConfigModule, 'getAiConfig', () => ({
        targetLanguage: 'zh-CN',
        providers: [{ id: 'p1', isActive: true, models: ['m1'] }],
        featureAssignment: { translation: { providerId: 'p1', model: 'm1' } },
    }));
    mockMethod(t, models.Email, 'findByPk', async () => rusEmail);
    mockMethod(t, models.TranslationCache, 'findOne', async ({ where }) => {
        if (where?.cacheKey === legacyKey) {
            return {
                id: 50,
                emailId: 701,
                cacheKey: legacyKey,
                targetLanguage: 'zh-CN',
                isStructured: true,
                sourceHash: legacyHash,
                expiresAt: null,
                translation: JSON.stringify([
                    { original: legacyText, translated: '这是一个示例' },
                ]),
            };
        }
        return null;
    });
    mockMethod(t, models.TranslationCache, 'findAll', async () => []);

    const res = createMockRes();
    await handler({ params: { emailId: '701' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.cached, true);
    assert.equal(res.body.targetLanguage, 'zh-CN');
    assert.equal(res.body.sourceHash, hashTranslationText('Это пример'));
    assert.deepEqual(res.body.translation, [
        { original: 'Это пример', translated: '这是一个示例' },
    ]);

    // Unhealable email with stale mismatched hash -> MUST return cached: false (no blind emailId fallback)
    const badEmail = {
        id: 702,
        accountId: 1,
        subject: 'Help',
        body: '',
        htmlBody: '<p>&Ecy; &amp;Ecy;</p>',
        MailAccount: { id: 1, isActive: true, lifecycleState: 'active' },
    };
    mockMethod(t, models.Email, 'findByPk', async () => badEmail);
    const res2 = createMockRes();
    await handler({ params: { emailId: '702' } }, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.cached, false);
});

test('GET /translate/jobs/:jobId marks stale mismatched succeeded job as status="stale" without leaking old text', async (t) => {
    const handler = getRouteHandler('get', '/translate/jobs/:jobId');
    const email = {
        id: 703,
        accountId: 1,
        subject: 'Help',
        body: '',
        htmlBody: '<p>&Ecy; &amp;Ecy;</p>',
        MailAccount: { id: 1, isActive: true, lifecycleState: 'active' },
    };

    mockMethod(t, aiConfigModule, 'getAiConfig', () => ({ targetLanguage: 'zh-CN' }));
    mockMethod(t, models.Email, 'findByPk', async () => email);
    mockMethod(t, translationJobs, 'getJob', async () => ({
        id: 801,
        emailId: 703,
        type: 'body',
        status: 'succeeded',
        isStructured: true,
        targetLanguage: 'zh-CN',
        sourceHash: hashTranslationText('&Ecy; &Ecy;'),
        sourceText: '&Ecy; &Ecy;',
        translation: JSON.stringify([{ original: '&Ecy; &Ecy;', translated: '旧结果' }]),
        attempts: 1,
        maxAttempts: 5,
    }));

    const res = createMockRes();
    await handler({ params: { jobId: '801' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'stale');
    assert.equal(res.body.translation, null);
    assert.equal(res.body.sourceText, null);
});

test('GET /translate/jobs/by-email/:emailId ignores in-flight simple=true body jobs', async (t) => {
    const handler = getRouteHandler('get', '/translate/jobs/by-email/:emailId');
    const email = {
        id: 704,
        accountId: 1,
        subject: 'Hi',
        body: 'Hello there',
        htmlBody: null,
        MailAccount: { id: 1, isActive: true, lifecycleState: 'active' },
    };
    const bodyHash = hashTranslationText('Hello there');

    mockMethod(t, aiConfigModule, 'getAiConfig', () => ({ targetLanguage: 'zh-CN' }));
    mockMethod(t, models.Email, 'findByPk', async () => email);
    mockMethod(t, models.TranslationJob, 'findAll', async () => [
        {
            id: 901,
            emailId: 704,
            type: 'body',
            status: 'running',
            simple: true,
            isStructured: false,
            targetLanguage: 'zh-CN',
            sourceHash: bodyHash,
        },
    ]);

    const res = createMockRes();
    await handler({ params: { emailId: '704' }, query: { type: 'body' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.jobId, null);
});
