// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTHORIZATION_KEYSET_VERSION, AUTHORIZATION_KEYSET_VERSION_HEADER } from '../auth/authorization';
import { api } from './client';

function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
});

afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('dispute API client scoping', () => {
    it('passes accountId to dispute stats endpoint', async () => {
        const fetchMock = vi.fn(async () => jsonResponse({
            totalQueries: 0,
            disputeQueries: 0,
            noDisputeQueries: 0,
            errorQueries: 0,
            last24hQueries: 0,
        }));
        vi.stubGlobal('fetch', fetchMock);

        await api.getDisputeStats({ accountId: 3 });

        expect(fetchMock).toHaveBeenCalledWith('/api/dispute-logs/stats?accountId=3', {
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer test-token',
                [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
            },
        });
    });

    it('passes accountId in manual dispute check body', async () => {
        const fetchMock = vi.fn(async () => jsonResponse({
            hasDispute: false,
            disputeConfig: {
                accountId: 2,
                accountExternalCode: 'GAM',
                configScope: 'missing',
                configured: false,
            },
        }));
        vi.stubGlobal('fetch', fetchMock);

        await api.checkDispute('customer@example.com', { accountId: 2 });

        expect(fetchMock).toHaveBeenCalledWith('/api/dispute-check', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer test-token',
                [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
            },
            body: JSON.stringify({ email: 'customer@example.com', accountId: 2 }),
        });
    });
});

describe('email search API client', () => {
    it('passes the explicit search mode and AbortSignal', async () => {
        const fetchMock = vi.fn(async () => jsonResponse({
            results: [],
            count: 0,
            limit: 100,
            offset: 0,
            query: { mode: 'address', q: 'example.com' },
        }));
        vi.stubGlobal('fetch', fetchMock);
        const controller = new AbortController();

        await api.searchEmails({
            mode: 'address',
            q: 'example.com',
            limit: 100,
            offset: 0,
        }, { signal: controller.signal });

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/emails/search?mode=address&q=example.com&limit=100&offset=0',
            {
                headers: { Authorization: 'Bearer test-token' },
                signal: controller.signal,
            }
        );
    });
});

describe('manual outbound send API client', () => {
    const idempotencyKey = '1b2f7f1a-e8e3-4e0a-a4cc-221917f607ac';

    it('sends the same explicit idempotency header contract for replies and forwards', async () => {
        const fetchMock = vi.fn(async () => jsonResponse({ success: true, messageId: 'message-1' }));
        vi.stubGlobal('fetch', fetchMock);

        await api.replyToEmail(101, '<p>Reply</p>', true, [], [], 'Re: Subject', idempotencyKey);
        await api.forwardEmail(102, 'recipient@example.com', '<p>Forward</p>', idempotencyKey);

        expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/emails/101/reply', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer test-token',
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify({
                content: '<p>Reply</p>',
                isHtml: true,
                attachments: [],
                bcc: [],
                subject: 'Re: Subject',
            }),
        });
        expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/emails/102/forward', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer test-token',
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify({ to: 'recipient@example.com', message: '<p>Forward</p>' }),
        });
    });

    it('treats an HTTP 202 as in-flight instead of successful delivery', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            code: 'OUTBOUND_SEND_IN_PROGRESS',
            error: '发送请求正在处理',
        }), {
            status: 202,
            headers: { 'Content-Type': 'application/json' },
        })));

        await expect(api.forwardEmail(102, 'recipient@example.com', '<p>Forward</p>', idempotencyKey))
            .rejects.toMatchObject({
                name: 'OutboundSendApiError',
                status: 202,
                code: 'OUTBOUND_SEND_IN_PROGRESS',
                preserveIntent: true,
            });
    });
});

describe('agent workload export API client', () => {
    it('downloads the selected account and date range with the UTF-8 response filename', async () => {
        const filename = '客服工作量_ALPHA_2026-07-01_2026-07-31.xlsx';
        const fetchMock = vi.fn(async () => new Response('xlsx-data', {
            status: 200,
            headers: {
                'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'Content-Disposition': `attachment; filename="agent-workload.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
            },
        }));
        vi.stubGlobal('fetch', fetchMock);

        const result = await api.exportAgentWorkload({
            accountId: 3,
            startDate: '2026-07-01',
            endDate: '2026-07-31',
        });

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/statistics/agents/export?accountId=3&startDate=2026-07-01&endDate=2026-07-31',
            {
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: 'Bearer test-token',
                    [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
                },
            }
        );
        expect(result.filename).toBe(filename);
        expect(await result.blob.text()).toBe('xlsx-data');
    });

    it('uses the default 30-day period and surfaces server validation messages', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({
            error: '单次最多导出 31 个自然日',
        }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
        }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(api.exportAgentWorkload({ accountId: 3, period: '30d' }))
            .rejects.toThrow('单次最多导出 31 个自然日');
        expect(fetchMock).toHaveBeenCalledWith(
            '/api/statistics/agents/export?accountId=3&period=30d',
            expect.any(Object)
        );
    });
});

describe('smart polish API client', () => {
    it('sends only authoritative email context and resets failed provider chunks', async () => {
        const events = [
            { reset: true },
            { chunk: 'invalid candidate' },
            { reset: true },
            { chunk: 'valid candidate' },
            {
                done: true,
                polished: 'Valid reply\n\nAcme(Acme)',
                detectedLanguage: 'English',
                targetLanguage: 'English',
                original: 'draft',
            },
        ];
        const fetchMock = vi.fn(async () => new Response(
            events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ));
        const onChunk = vi.fn();
        const onReset = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        const result = await api.smartPolishTextStream('draft', 101, onChunk, onReset);

        expect(fetchMock).toHaveBeenCalledWith('/api/ai/smart-polish-stream', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer test-token',
            },
            body: JSON.stringify({ text: 'draft', emailId: 101 }),
        });
        expect(onReset).toHaveBeenCalledTimes(2);
        expect(onChunk.mock.calls).toEqual([['invalid candidate'], ['valid candidate']]);
        expect(result.polished).toBe('Valid reply\n\nAcme(Acme)');
    });

    it('preserves typed refresh errors from smart polish preflight', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({
            code: 'CLIENT_REFRESH_REQUIRED',
            error: '页面版本已更新，请刷新后重试',
        }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
        }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(api.smartPolishText('draft', 101)).rejects.toMatchObject({
            name: 'SmartPolishApiError',
            code: 'CLIENT_REFRESH_REQUIRED',
            message: '页面版本已更新，请刷新后重试',
        });
    });
});

describe('bot notification v2 API client', () => {
    const settings = {
        enabled: true,
        configVersion: '9',
        activationEpoch: '4',
        eligibleFromWindow: '2026-09-07T11:00:00.000Z',
        dispatchVersion: 2,
        deliveryPolicy: {
            schedule: 'hourly',
            timezone: 'Asia/Shanghai',
            splitBy: 'business_line',
            historicalIncluded: false,
            retryMode: 'bounded',
        },
        templates: {
            base: {
                defaultTemplate: '业务线：{{businessLine}}\n邮件数量：{{count}}',
                variables: [{ key: 'count', token: '{{count}}', label: '邮件数量', required: true, example: '17' }],
                limits: { templateCharacters: 2000, renderedCharacters: 4096 },
            },
            analysis: {
                defaultTemplate: '分析：{{analysisConclusion}}',
                variables: [{ key: 'analysisConclusion', token: '{{analysisConclusion}}', label: '分析结论', required: true, example: '高度集中' }],
                limits: { templateCharacters: 2000, renderedCharacters: 4096 },
            },
        },
    };
    const robot = {
        id: '42',
        name: '运营群',
        note: '晚班值守',
        enabled: true,
        aiEnabled: true,
        configVersion: '7',
        activationEpoch: '2',
        analysisEpoch: '3',
        credentialVersion: '5',
        eligibleFromWindow: '2026-09-07T12:00:00.000Z',
        analysisEligibleFromWindow: '2026-09-07T12:00:00.000Z',
        testCooldownUntil: null,
        updatedAt: '2026-09-07T10:30:00.000Z',
        deletedAt: null,
        webhook: { configured: true, masked: 'https://hooks.example.com/services/****abcd' },
        signingSecretConfigured: true,
        credentialState: 'configured',
        savedVersion: {
            baseEnabled: true,
            id: '88',
            configVersion: '7',
            effectiveFromWindow: '2026-09-07T12:00:00.000Z',
            scope: { mode: 'selected', accountIds: [101] },
            message: { bodyTemplate: '业务线：{{businessLine}}\n邮件数量：{{count}}' },
            analysis: {
                threshold: 15,
                primary: { providerId: 'provider-a', model: 'model-a' },
                fallback: { providerId: null, model: null },
                messageTemplate: '分析：{{analysisConclusion}}',
            },
        },
        activeVersion: null,
        effectiveAt: '2026-09-07T12:00:00.000Z',
        lastDelivery: null,
        lastTest: null,
    };

    it('uses the v2 settings, robot list, detail, delivery and business-line routes with keyset filters', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/business-lines')) {
                return jsonResponse([{ id: 101, externalCode: 'ALPHA', displayName: 'Acme', operational: true }]);
            }
            if (url.includes('/deliveries')) {
                return jsonResponse({ items: [], nextCursor: 'next-delivery', total: 0 });
            }
            if (url.includes('/robots/42')) return jsonResponse(robot);
            if (url.includes('/robots')) return jsonResponse({ items: [robot], nextCursor: 'next-robot', total: 1 });
            return jsonResponse(settings);
        });
        vi.stubGlobal('fetch', fetchMock);
        const controller = new AbortController();

        await api.getBotNotificationSettings({ signal: controller.signal });
        await api.getBotNotificationRobots({ q: '运营', status: 'enabled', businessLineId: 101, cursor: 'c1', limit: 20 }, { signal: controller.signal });
        await api.getBotNotificationRobot('42', { signal: controller.signal });
        await api.getBotNotificationBusinessLines({ signal: controller.signal });
        await api.getBotNotificationDeliveries({ robotId: '42', accountId: 101, type: 'analysis', status: 'unknown', cursor: 'd1', limit: 30 }, { signal: controller.signal });

        expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/bot-notification/settings', {
            headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
            signal: controller.signal,
        });
        expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/bot-notification/robots?q=%E8%BF%90%E8%90%A5&status=enabled&businessLineId=101&cursor=c1&limit=20', {
            headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
            signal: controller.signal,
        });
        expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/bot-notification/robots/42', expect.any(Object));
        expect(fetchMock).toHaveBeenNthCalledWith(4, '/api/bot-notification/business-lines', expect.any(Object));
        expect(fetchMock).toHaveBeenNthCalledWith(5, '/api/bot-notification/deliveries?robotId=42&accountId=101&type=analysis&status=unknown&cursor=d1&limit=30', expect.any(Object));
    });

    it('creates a robot with an explicit idempotency key and never serializes saved credential state', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify(robot), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
        })) as unknown as ReturnType<typeof vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>>;
        vi.stubGlobal('fetch', fetchMock);

        await api.createBotNotificationRobot({
            baseEnabled: true,
            name: '运营群',
            note: '晚班值守',
            enabled: false,
            scope: { mode: 'selected', accountIds: [101] },
            message: { bodyTemplate: '业务线：{{businessLine}}\n邮件数量：{{count}}' },
            analysis: {
                enabled: true,
                threshold: 15,
                primary: { providerId: 'provider-a', model: 'model-a' },
                fallback: { providerId: null, model: null },
                messageTemplate: '分析：{{analysisConclusion}}',
            },
        }, '550e8400-e29b-41d4-a716-446655440000');

        const request = fetchMock.mock.calls[0][1] as RequestInit;
        expect(fetchMock).toHaveBeenCalledWith('/api/bot-notification/robots', {
            method: 'POST',
            headers: expect.objectContaining({
                Authorization: 'Bearer test-token',
                'Idempotency-Key': '550e8400-e29b-41d4-a716-446655440000',
            }),
            body: expect.any(String),
        });
        expect(JSON.parse(String(request.body))).not.toHaveProperty('webhook');
        expect(String(request.body)).not.toContain('masked');
        expect(String(request.body)).not.toContain('signingSecretConfigured');
        expect(String(request.body)).not.toContain('credentialState');
    });

    it('updates, soft deletes and tests a specific robot using saved version contracts', async () => {
        const testResult = {
            id: '901',
            requestId: 'a8d96ff0-26e2-49ec-85b1-0a84c2fe5c33',
            robotId: '42',
            messageType: 'analysis',
            status: 'unknown',
            requestStartedAt: '2026-09-07T10:31:00.000Z',
            finishedAt: '2026-09-07T10:31:12.000Z',
            lastHttpStatus: 504,
            lastProviderCode: null,
            lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_TIMEOUT',
            lastProviderInfo: 'timeout',
        };
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith('/test')) return jsonResponse(testResult);
            if (init?.method === 'DELETE') return jsonResponse({ id: '42', deletedAt: '2026-09-07T10:40:00.000Z', cancelledDeliveryCount: 3 });
            return jsonResponse({ ...robot, configVersion: '8' });
        });
        vi.stubGlobal('fetch', fetchMock);

        await api.updateBotNotificationRobot('42', {
            baseEnabled: true,
            expectedConfigVersion: '7',
            name: '运营群',
            note: '晚班值守',
            enabled: true,
            scope: { mode: 'all', accountIds: [] },
            message: { bodyTemplate: '业务线：{{businessLine}}\n邮件数量：{{count}}' },
            analysis: {
                enabled: false,
                threshold: 15,
                primary: { providerId: null, model: null },
                fallback: { providerId: null, model: null },
                messageTemplate: '分析：{{analysisConclusion}}',
            },
        });
        await api.deleteBotNotificationRobot('42', '8');
        const returnedTest = await api.testBotNotificationRobot('42', {
            expectedConfigVersion: '8',
            messageType: 'analysis',
            requestId: 'a8d96ff0-26e2-49ec-85b1-0a84c2fe5c33',
        });

        expect(returnedTest.status).toBe('unknown');
        expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/bot-notification/robots/42', expect.objectContaining({ method: 'PUT' }));
        expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/bot-notification/robots/42', expect.objectContaining({
            method: 'DELETE',
            body: JSON.stringify({ expectedConfigVersion: '8' }),
        }));
        expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/bot-notification/robots/42/test', expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({
                expectedConfigVersion: '8',
                messageType: 'analysis',
                requestId: 'a8d96ff0-26e2-49ec-85b1-0a84c2fe5c33',
            }),
        }));
    });

    it.each([
        ['ROBOT_CONFIG_CONFLICT', '机器人配置已被其他管理员更新，请重新加载后再保存。'],
        ['ROBOT_WEBHOOK_DUPLICATE', 'Webhook 已被其他机器人使用，请检查目标群。'],
        ['ROBOT_BUSY', '机器人当前有在途发送或测试，请稍后重试。'],
        ['ROBOT_IDEMPOTENCY_CONFLICT', '请求标识已用于不同机器人配置，请保留草稿后刷新。'],
        ['BOT_NOTIFICATION_UPGRADE_REQUIRED', '机器人通知已升级，请刷新页面后使用新版配置。'],
    ])('maps %s to a safe Chinese message', async (code, message) => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            code,
            error: 'raw provider text that should not be shown',
        }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
        })));

        await expect(api.getBotNotificationRobot('42')).rejects.toMatchObject({
            code,
            status: 409,
            message,
        });
    });

    it('rejects a malformed 200 response instead of returning an empty typed object', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('not-json', {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
        })));

        await expect(api.getBotNotificationSettings()).rejects.toMatchObject({
            name: 'BotNotificationApiError',
            status: 200,
            message: '获取机器人通知全局设置失败',
        });
    });
});

describe('smart polish stream API client', () => {
    function sseResponse(events: unknown[]) {
        const encoder = new TextEncoder();
        const body = events.map(ev => `data: ${JSON.stringify(ev)}\n\n`).join('');
        return new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode(body));
                controller.close();
            },
        }), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        });
    }

    it('preserves omitted, explicit null, and string polishedChinese values distinctly', async () => {
        // 1. Omitted polishedChinese (older server compatibility) -> undefined
        vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
            { reset: true },
            { chunk: '<<<REPLY>>>\nHello\n<<<ZH_REVIEW>>>\n你好' },
            { done: true, polished: 'Hello', detectedLanguage: 'English', targetLanguage: 'English', original: '你好' },
        ])));
        const onReset = vi.fn();
        const omitted = await api.smartPolishTextStream('你好', 1, vi.fn(), onReset);
        expect(onReset).toHaveBeenCalledTimes(1);
        expect(omitted.polishedChinese).toBeUndefined();

        // 2. Explicit null polishedChinese -> null (must not become undefined)
        vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
            { done: true, polished: 'Hello', polishedChinese: null, detectedLanguage: 'English', targetLanguage: 'English', original: '你好' },
        ])));
        const explicitNull = await api.smartPolishTextStream('你好', 1, vi.fn());
        expect(explicitNull.polishedChinese).toBeNull();

        // 3. String polishedChinese -> exact string
        vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
            { done: true, polished: 'Hello', polishedChinese: '你好', detectedLanguage: 'English', targetLanguage: 'English', original: '你好' },
        ])));
        const withReview = await api.smartPolishTextStream('你好', 1, vi.fn());
        expect(withReview.polishedChinese).toBe('你好');
    });
});
