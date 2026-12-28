const { isValidExternalCodeFormat } = require('../../utils/externalAccounts');
const { buildSenderSnapshot, buildIssueStatistics, formatStatistics } = require('./senderStatistics');

const TEMPLATE_KIND = Object.freeze({
    BASE: 'base',
    ANALYSIS: 'analysis',
});

const TEMPLATE_LIMITS = Object.freeze({
    templateCharacters: 2000,
    renderedCharacters: 4096,
});

const DEFAULT_MESSAGE_TEMPLATE = [
    '【新邮件通知（每小时汇总）】',
    '业务线：{{businessLine}}',
    '邮件数量：{{count}}封',
].join('\n');

const DEFAULT_ANALYSIS_MESSAGE_TEMPLATE = [
    '【新邮件高峰分析】',
    '业务线：{{businessLine}}',
    '统计时段：{{windowStart}} - {{windowEnd}}',
    '分析范围：{{analysisCoverage}}封',
    '结论：{{analysisConclusion}}',
    '主要问题：{{dominantIssue}}（{{dominantCount}}封，{{dominantShare}}）',
    '问题分布：{{issueBreakdown}}',
].join('\n');

const TEST_MESSAGE_MARKER = '【机器人通知测试，请勿作为正式通知】';

function defineVariable(key, label, example, required, requiredAlternatives) {
    return Object.freeze({
        key,
        token: `{{${key}}}`,
        label,
        example,
        required,
        ...(requiredAlternatives ? { requiredAlternatives: Object.freeze(requiredAlternatives) } : {}),
    });
}

const USER_VARIABLES = Object.freeze([
    defineVariable('userCount', '已识别用户数（按保存邮箱）', '7', false),
    defineVariable('repeatUserCount', '多次发信用户数', '4', false),
    defineVariable('repeatUserEmailCount', '多次发信用户的邮件总数', '14', false),
    defineVariable('additionalEmailCount', '每位用户首封之外的邮件数', '10', false),
    defineVariable('unknownSenderEmailCount', '未识别发件人的邮件数', '0', false),
    defineVariable('userCoverage', '发件邮箱识别覆盖量', '17/17', false),
    defineVariable('userSummary', '用户统计汇总', '已识别7位用户，4位多次发信', false),
    defineVariable('repeatUserBreakdown', '多次发信用户分布（匿名）', 'U001 5封；U002 4封', false),
]);

const BASE_VARIABLES = Object.freeze([
    defineVariable('businessLine', '业务线', 'SUPPORT', true),
    defineVariable('count', '邮件数量', '17', true),
    defineVariable('windowStart', '统计开始时间', '2026-09-04 14:00', false),
    defineVariable('windowEnd', '统计结束时间', '2026-09-04 15:00', false),
    ...USER_VARIABLES,
]);

const ANALYSIS_VARIABLES = Object.freeze([
    defineVariable('businessLine', '业务线', 'SUPPORT', true),
    defineVariable('count', '邮件数量', '17', false),
    defineVariable('windowStart', '统计开始时间', '2026-09-04 14:00', true),
    defineVariable('windowEnd', '统计结束时间', '2026-09-04 15:00', true),
    defineVariable('analysisConclusion', '分析结论', '高度集中', true),
    defineVariable('dominantIssue', '主要问题', '登录验证码无法收到', true),
    defineVariable('dominantCount', '主要问题数量', '14', true),
    defineVariable('dominantShare', '主要问题占比', '82%', true),
    defineVariable('issueBreakdown', '问题分布', '登录问题 14；退款咨询 3', true, ['issueUserBreakdown']),
    defineVariable('analysisCoverage', '分析覆盖量', '17/17', true),
    ...USER_VARIABLES,
    defineVariable('dominantUserCount', '主要问题涉及用户数', '4', false),
    defineVariable('issueUserBreakdown', '问题与用户分布', '登录问题 14封/已识别4位用户；退款咨询 3封/已识别3位用户', false),
    defineVariable('issueUserDetails', '问题关联用户（匿名）', '登录问题：U001 5封；U002 4封', false),
]);

const TEMPLATE_VARIABLES = Object.freeze({
    [TEMPLATE_KIND.BASE]: BASE_VARIABLES,
    [TEMPLATE_KIND.ANALYSIS]: ANALYSIS_VARIABLES,
});

const PROFILE_BY_KIND = Object.freeze(Object.fromEntries(
    Object.entries(TEMPLATE_VARIABLES).map(([kind, variables]) => [kind, Object.freeze({
        variables,
        allowed: new Set(variables.map(variable => variable.key)),
        required: Object.freeze(variables.filter(variable => variable.required).map(variable => variable.key)),
    })]),
));

const ANALYSIS_CONCLUSIONS = new Set(['全部同类', '高度集中', '多类型混合', '证据不足']);
const VARIABLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;
// eslint-disable-next-line no-control-regex -- intentionally rejects control characters in variable values
const DISALLOWED_CONTROL_PATTERN = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/u;
const SHANGHAI_TIME_ZONE = 'Asia/Shanghai';
const HOUR_MS = 60 * 60 * 1000;

const dateTimeFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: SHANGHAI_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
});

class BotNotificationTemplateError extends Error {
    constructor(code, message) {
        super(message ? `${code}: ${message}` : code);
        this.name = 'BotNotificationTemplateError';
        this.code = code;
    }
}

function fail(code, message) {
    throw new BotNotificationTemplateError(code, message);
}

function countCharacters(value) {
    return Array.from(String(value)).length;
}

function getProfile(kind) {
    if (!Object.hasOwn(PROFILE_BY_KIND, kind)) {
        fail('BOT_NOTIFICATION_TEMPLATE_KIND_INVALID', 'template kind must be base or analysis');
    }
    return PROFILE_BY_KIND[kind];
}

function parseTemplate(kind, template) {
    const profile = getProfile(kind);
    if (typeof template !== 'string' || countCharacters(template) === 0) {
        fail('BOT_NOTIFICATION_TEMPLATE_REQUIRED', 'template is required');
    }
    if (countCharacters(template) > TEMPLATE_LIMITS.templateCharacters) {
        fail('BOT_NOTIFICATION_TEMPLATE_TOO_LONG', 'template exceeds character limit');
    }
    if (DISALLOWED_CONTROL_PATTERN.test(template)) {
        fail('BOT_NOTIFICATION_TEMPLATE_MALFORMED', 'template contains disallowed control characters');
    }

    const tokens = [];
    const usedVariables = [];
    let literalStart = 0;
    let cursor = 0;

    while (cursor < template.length) {
        if (template.startsWith('{{', cursor)) {
            if (cursor > literalStart) {
                tokens.push({ type: 'text', value: template.slice(literalStart, cursor) });
            }

            const tokenEnd = template.indexOf('}}', cursor + 2);
            if (tokenEnd < 0) {
                fail('BOT_NOTIFICATION_TEMPLATE_MALFORMED', 'template contains an unclosed variable');
            }

            const name = template.slice(cursor + 2, tokenEnd);
            if (!VARIABLE_NAME_PATTERN.test(name)) {
                fail('BOT_NOTIFICATION_TEMPLATE_MALFORMED', 'template variable syntax is invalid');
            }
            if (!profile.allowed.has(name)) {
                fail('BOT_NOTIFICATION_TEMPLATE_UNKNOWN_VARIABLE', 'template contains an unknown variable');
            }

            tokens.push({ type: 'variable', name });
            usedVariables.push(name);
            cursor = tokenEnd + 2;
            literalStart = cursor;
            continue;
        }

        if (template.startsWith('}}', cursor)) {
            fail('BOT_NOTIFICATION_TEMPLATE_MALFORMED', 'template contains an unmatched variable terminator');
        }

        cursor += 1;
    }

    if (literalStart < template.length) {
        tokens.push({ type: 'text', value: template.slice(literalStart) });
    }

    const usedSet = new Set(usedVariables);
    for (const required of profile.required) {
        const alternatives = profile.variables.find(variable => variable.key === required)?.requiredAlternatives || [];
        if (!usedSet.has(required) && !alternatives.some(key => usedSet.has(key))) {
            fail('BOT_NOTIFICATION_TEMPLATE_REQUIRED_VARIABLE', 'template is missing a required variable');
        }
    }

    return {
        characterCount: countCharacters(template),
        tokens,
        variables: Array.from(usedSet),
    };
}

function validateMessageTemplate(kind, template) {
    const parsed = parseTemplate(kind, template);
    return {
        kind,
        characterCount: parsed.characterCount,
        variables: parsed.variables,
    };
}

function parseDate(value) {
    const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (!Number.isFinite(date.getTime())) {
        fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'template window is invalid');
    }
    return date;
}

function formatShanghaiDateTime(value) {
    const date = parseDate(value);
    const parts = Object.fromEntries(
        dateTimeFormatter.formatToParts(date)
            .filter(part => part.type !== 'literal')
            .map(part => [part.type, part.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function assertSafeText(value, field) {
    const text = String(value ?? '');
    if (!text || DISALLOWED_CONTROL_PATTERN.test(text)) {
        fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', `${field} is invalid`);
    }
    return text;
}

function buildRenderContext(kind, context = {}, variables = null) {
    getProfile(kind);

    const businessLine = String(context.businessLine ?? '');
    if (
        !isValidExternalCodeFormat(businessLine)
        || businessLine !== businessLine.trim().toUpperCase()
    ) {
        fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'business line is invalid');
    }

    if (!Number.isSafeInteger(context.count) || context.count <= 0) {
        fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'notification count must be a positive safe integer');
    }

    const windowStart = parseDate(context.windowStart);
    const windowEnd = parseDate(context.windowEnd);
    if (windowEnd.getTime() <= windowStart.getTime()) {
        fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'template window must be half-open and increasing');
    }

    const values = {
        businessLine,
        count: String(context.count),
        windowStart: formatShanghaiDateTime(windowStart),
        windowEnd: formatShanghaiDateTime(windowEnd),
    };

    if (kind === TEMPLATE_KIND.ANALYSIS) {
        const analysisConclusion = assertSafeText(context.analysisConclusion, 'analysisConclusion');
        if (!ANALYSIS_CONCLUSIONS.has(analysisConclusion)) {
            fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'analysis conclusion is invalid');
        }
        if (
            !Number.isSafeInteger(context.dominantCount)
            || context.dominantCount < 0
            || context.dominantCount > context.count
        ) {
            fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'dominant count is invalid');
        }

        const dominantShare = assertSafeText(context.dominantShare, 'dominantShare');
        if (!/^(?:100|[0-9]{1,2})(?:\.\d+)?%$/.test(dominantShare)) {
            fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'dominant share is invalid');
        }

        const analysisCoverage = assertSafeText(context.analysisCoverage, 'analysisCoverage');
        const coverageMatch = analysisCoverage.match(/^(\d+)\/(\d+)$/);
        if (!coverageMatch) {
            fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'analysis coverage is invalid');
        }
        const covered = Number(coverageMatch[1]);
        const total = Number(coverageMatch[2]);
        if (
            !Number.isSafeInteger(covered)
            || !Number.isSafeInteger(total)
            || covered !== total
            || total !== context.count
        ) {
            fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'analysis coverage does not match notification count');
        }

        values.analysisConclusion = analysisConclusion;
        values.dominantIssue = assertSafeText(context.dominantIssue, 'dominantIssue');
        values.dominantCount = String(context.dominantCount);
        values.dominantShare = dominantShare;
        if (!variables || variables.includes('issueBreakdown')) values.issueBreakdown = assertSafeText(context.issueBreakdown, 'issueBreakdown');
        values.analysisCoverage = analysisCoverage;
    }

    return values;
}

function renderMessageTemplate({ kind, template, context }) {
    const parsed = parseTemplate(kind, template);
    const statistics = formatStatistics({ snapshot: context?.senderStats, result: context?.analysisResult,
        count: context?.count, kind, variables: parsed.variables });
    const values = { ...buildRenderContext(kind, context, parsed.variables), ...statistics.values };
    let text = parsed.tokens.map(token => (
        token.type === 'text' ? token.value : values[token.name]
    )).join('');
    if (statistics.coverage) text += `\n${statistics.coverage}`;

    if (countCharacters(text) > TEMPLATE_LIMITS.renderedCharacters) {
        fail('BOT_NOTIFICATION_RENDER_TOO_LONG', 'rendered message exceeds character limit');
    }
    if (DISALLOWED_CONTROL_PATTERN.test(text)) {
        fail('BOT_NOTIFICATION_TEMPLATE_CONTEXT_INVALID', 'rendered message contains disallowed control characters');
    }

    return text;
}

function buildAnalysisSample(overrides = {}) {
    return {
        analysisConclusion: '高度集中',
        dominantIssue: '登录验证码无法收到',
        dominantCount: 14,
        dominantShare: '82%',
        issueBreakdown: '登录问题 14；退款咨询 3',
        analysisCoverage: '17/17',
        ...overrides,
    };
}

function getPreviewContext(kind) {
    const base = {
        businessLine: 'SUPPORT',
        count: 17,
        windowStart: new Date('2026-09-04T06:00:00.000Z'),
        windowEnd: new Date('2026-09-04T07:00:00.000Z'),
    };
    const groups = [1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 5, 6, 7];
    const senderStats = buildSenderSnapshot(groups.map((group, index) => ({
        id: index + 1, emailId: index + 1, accountId: 1, occurredAt: base.windowStart,
        email: { id: index + 1, accountId: 1, from: `fixture-${group}@example.invalid` },
    })));
    if (kind !== TEMPLATE_KIND.ANALYSIS) return { ...base, senderStats };
    const analysisResult = { ...buildAnalysisSample(), sourceEmailCount: 17, clusters: [
        { clusterLabel: '登录验证码无法收到', count: 14, opaqueIds: senderStats.members.slice(0, 14).map(row => row.opaqueId) },
        { clusterLabel: '退款咨询', count: 3, opaqueIds: senderStats.members.slice(14).map(row => row.opaqueId) },
    ] };
    analysisResult.userStatistics = buildIssueStatistics(analysisResult, senderStats,
        senderStats.members.map(({ emailId, opaqueId }) => ({ emailId, opaqueId })));
    return { ...base, ...buildAnalysisSample(), senderStats, analysisResult };
}

function renderPreviewMessage(kind, template) {
    const context = getPreviewContext(kind);
    const text = renderMessageTemplate({ kind, template, context });
    return {
        text,
        characterCount: countCharacters(text),
        sample: { ...buildRenderContext(kind, context), ...formatStatistics({ snapshot: context.senderStats,
            result: context.analysisResult, count: context.count, kind,
            variables: parseTemplate(kind, template).variables }).values },
    };
}

function renderTestMessage(kind, template, now = new Date()) {
    const instant = parseDate(now);
    const windowStart = new Date(Math.floor(instant.getTime() / HOUR_MS) * HOUR_MS);
    const context = {
        ...getPreviewContext(kind),
        businessLine: 'TEST',
        count: 17,
        windowStart,
        windowEnd: new Date(windowStart.getTime() + HOUR_MS),
        ...(kind === TEMPLATE_KIND.ANALYSIS ? buildAnalysisSample() : {}),
    };
    const rendered = renderMessageTemplate({ kind, template, context });
    const text = `${TEST_MESSAGE_MARKER}\n${rendered}`;
    if (countCharacters(text) > TEMPLATE_LIMITS.renderedCharacters) {
        fail('BOT_NOTIFICATION_RENDER_TOO_LONG', 'test message exceeds character limit');
    }
    return text;
}

module.exports = {
    BotNotificationTemplateError,
    DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    DEFAULT_MESSAGE_TEMPLATE,
    TEMPLATE_KIND,
    TEMPLATE_LIMITS,
    TEMPLATE_VARIABLES,
    TEST_MESSAGE_MARKER,
    renderMessageTemplate,
    renderPreviewMessage,
    renderTestMessage,
    validateMessageTemplate,
    _internal: {
        buildRenderContext,
        countCharacters,
        formatShanghaiDateTime,
        parseTemplate,
    },
};
