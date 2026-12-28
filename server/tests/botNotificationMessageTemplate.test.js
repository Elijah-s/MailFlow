const test = require('node:test');
const assert = require('node:assert/strict');

const {
    BotNotificationTemplateError,
    DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    DEFAULT_MESSAGE_TEMPLATE,
    TEMPLATE_LIMITS,
    TEMPLATE_VARIABLES,
    TEST_MESSAGE_MARKER,
    renderMessageTemplate,
    renderPreviewMessage,
    renderTestMessage,
    validateMessageTemplate,
    _internal,
} = require('../services/botNotification/messageTemplate');

const BASE_CONTEXT = Object.freeze({
    businessLine: 'SUPPORT',
    count: 17,
    windowStart: new Date('2026-09-04T06:00:00.000Z'),
    windowEnd: new Date('2026-09-04T07:00:00.000Z'),
});

const ANALYSIS_CONTEXT = Object.freeze({
    ...BASE_CONTEXT,
    analysisConclusion: '高度集中',
    dominantIssue: '登录验证码无法收到',
    dominantCount: 14,
    dominantShare: '82%',
    issueBreakdown: '登录问题 14；退款咨询 3',
    analysisCoverage: '17/17',
});

function assertTemplateError(action, expectedCode) {
    assert.throws(action, error => {
        assert.ok(error instanceof BotNotificationTemplateError);
        assert.equal(error.code, expectedCode);
        return true;
    });
}

test('default base template preserves the current production message byte-for-byte', () => {
    assert.equal(
        DEFAULT_MESSAGE_TEMPLATE,
        '【新邮件通知（每小时汇总）】\n业务线：{{businessLine}}\n邮件数量：{{count}}封',
    );
    assert.equal(
        renderMessageTemplate({ kind: 'base', template: DEFAULT_MESSAGE_TEMPLATE, context: BASE_CONTEXT }),
        '【新邮件通知（每小时汇总）】\n业务线：SUPPORT\n邮件数量：17封',
    );
});

test('template profiles expose only the allowed variables and required facts', () => {
    assert.deepEqual(
        TEMPLATE_VARIABLES.base.slice(0, 4).map(variable => [variable.key, variable.required]),
        [
            ['businessLine', true],
            ['count', true],
            ['windowStart', false],
            ['windowEnd', false],
        ],
    );
    assert.deepEqual(TEMPLATE_VARIABLES.base.slice(4).map(variable => variable.key), require('../services/botNotification/senderStatistics').COMMON_KEYS);
    assert.ok(TEMPLATE_VARIABLES.base.slice(4).every(variable => !variable.required));
    assert.deepEqual(TEMPLATE_VARIABLES.analysis.find(variable => variable.key === 'issueBreakdown').requiredAlternatives, ['issueUserBreakdown']);
    assert.deepEqual(
        TEMPLATE_VARIABLES.analysis.filter(variable => variable.required).map(variable => variable.key),
        [
            'businessLine',
            'windowStart',
            'windowEnd',
            'analysisConclusion',
            'dominantIssue',
            'dominantCount',
            'dominantShare',
            'issueBreakdown',
            'analysisCoverage',
        ],
    );
});

test('base templates support repeated variables and Shanghai window formatting', () => {
    const template = '{{businessLine}}/{{businessLine}} {{count}} {{windowStart}} - {{windowEnd}}';
    const validation = validateMessageTemplate('base', template);

    assert.deepEqual(validation.variables, ['businessLine', 'count', 'windowStart', 'windowEnd']);
    assert.equal(
        renderMessageTemplate({ kind: 'base', template, context: BASE_CONTEXT }),
        'SUPPORT/SUPPORT 17 2026-09-04 14:00 - 2026-09-04 15:00',
    );
    assert.equal(
        _internal.formatShanghaiDateTime(new Date('2026-09-03T16:00:00.000Z')),
        '2026-09-04 00:00',
    );
});

test('analysis default renders every required server-owned fact', () => {
    const text = renderMessageTemplate({
        kind: 'analysis',
        template: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        context: ANALYSIS_CONTEXT,
    });

    assert.match(text, /业务线：SUPPORT/);
    assert.match(text, /统计时段：2026-09-04 14:00 - 2026-09-04 15:00/);
    assert.match(text, /分析范围：17\/17封/);
    assert.match(text, /结论：高度集中/);
    assert.match(text, /登录验证码无法收到（14封，82%）/);
    assert.match(text, /登录问题 14；退款咨询 3/);
});

test('validation reports stable errors without echoing template contents', () => {
    const cases = [
        ['', 'BOT_NOTIFICATION_TEMPLATE_REQUIRED'],
        [`{{businessLine}}{{count}}${'x'.repeat(2001)}`, 'BOT_NOTIFICATION_TEMPLATE_TOO_LONG'],
        ['{{businessLine}}{{count}}{{senderEmail}}', 'BOT_NOTIFICATION_TEMPLATE_UNKNOWN_VARIABLE'],
        ['{{businessLine}}{{count}', 'BOT_NOTIFICATION_TEMPLATE_MALFORMED'],
        ['{{businessLine}}{{ count }}', 'BOT_NOTIFICATION_TEMPLATE_MALFORMED'],
        ['{{businessLine}}{{count}}\u0000secret-content', 'BOT_NOTIFICATION_TEMPLATE_MALFORMED'],
        ['{{businessLine}}', 'BOT_NOTIFICATION_TEMPLATE_REQUIRED_VARIABLE'],
    ];

    for (const [template, code] of cases) {
        assertTemplateError(() => validateMessageTemplate('base', template), code);
        try {
            validateMessageTemplate('base', template);
        } catch (error) {
            assert.doesNotMatch(error.message, /secret-content|senderEmail/);
        }
    }
});

test('validation rejects unknown template kinds without prototype lookups', () => {
    for (const kind of ['unknown', '__proto__', 'constructor']) {
        assertTemplateError(
            () => validateMessageTemplate(kind, DEFAULT_MESSAGE_TEMPLATE),
            'BOT_NOTIFICATION_TEMPLATE_KIND_INVALID',
        );
    }
});

test('analysis templates cannot omit any required analysis fact', () => {
    for (const variable of TEMPLATE_VARIABLES.analysis.filter(item => item.required)) {
        const template = DEFAULT_ANALYSIS_MESSAGE_TEMPLATE.replace(variable.token, '');
        assertTemplateError(
            () => validateMessageTemplate('analysis', template),
            'BOT_NOTIFICATION_TEMPLATE_REQUIRED_VARIABLE',
        );
    }
});

test('template character limits count Unicode code points rather than UTF-16 units', () => {
    const required = '{{businessLine}}{{count}}';
    const atLimit = `${required}${'🙂'.repeat(TEMPLATE_LIMITS.templateCharacters - Array.from(required).length)}`;
    const overLimit = `${atLimit}🙂`;

    assert.equal(validateMessageTemplate('base', atLimit).characterCount, 2000);
    assertTemplateError(
        () => validateMessageTemplate('base', overLimit),
        'BOT_NOTIFICATION_TEMPLATE_TOO_LONG',
    );
});

test('rendering rejects oversized output and invalid authoritative context', () => {
    assertTemplateError(
        () => renderMessageTemplate({
            kind: 'analysis',
            template: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
            context: { ...ANALYSIS_CONTEXT, dominantIssue: '问'.repeat(4096) },
        }),
        'BOT_NOTIFICATION_RENDER_TOO_LONG',
    );
    assertTemplateError(
        () => renderMessageTemplate({
            kind: 'base',
            template: DEFAULT_MESSAGE_TEMPLATE,
            context: { ...BASE_CONTEXT, businessLine: 'support' },
        }),
        'BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID',
    );
    assertTemplateError(
        () => renderMessageTemplate({
            kind: 'base',
            template: DEFAULT_MESSAGE_TEMPLATE,
            context: { ...BASE_CONTEXT, windowEnd: BASE_CONTEXT.windowStart },
        }),
        'BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID',
    );
    assertTemplateError(
        () => renderMessageTemplate({
            kind: 'analysis',
            template: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
            context: { ...ANALYSIS_CONTEXT, analysisCoverage: '16/17' },
        }),
        'BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID',
    );
});

test('preview uses fixed server samples and reports rendered character count', () => {
    const base = renderPreviewMessage('base', DEFAULT_MESSAGE_TEMPLATE);
    const analysis = renderPreviewMessage('analysis', DEFAULT_ANALYSIS_MESSAGE_TEMPLATE);

    assert.equal(base.sample.businessLine, 'SUPPORT');
    assert.equal(base.sample.windowStart, '2026-09-04 14:00');
    assert.equal(base.characterCount, Array.from(base.text).length);
    assert.equal(analysis.sample.analysisCoverage, '17/17');
    assert.match(analysis.text, /高度集中/);
});

test('test rendering adds an immutable marker outside both saved templates', () => {
    const now = new Date('2026-09-04T06:30:00.000Z');
    const base = renderTestMessage('base', DEFAULT_MESSAGE_TEMPLATE, now);
    const analysis = renderTestMessage('analysis', DEFAULT_ANALYSIS_MESSAGE_TEMPLATE, now);

    assert.ok(base.startsWith(`${TEST_MESSAGE_MARKER}\n`));
    assert.ok(analysis.startsWith(`${TEST_MESSAGE_MARKER}\n`));
    assert.match(base, /业务线：TEST/);
    assert.match(analysis, /统计时段：2026-09-04 14:00 - 2026-09-04 15:00/);
    assert.match(analysis, /分析范围：17\/17封/);
});
