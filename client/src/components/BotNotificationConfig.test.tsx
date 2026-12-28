// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    api,
    BotNotificationApiError,
    type BotNotificationStatus,
    type BotNotificationBusinessLine,
    type BotNotificationRobot,
    type BotNotificationSettings,
    type BotNotificationTemplateVariable,
    type BotNotificationTestRecord,
} from '../api/client';
import BotNotificationConfig from './BotNotificationConfig';

const BASE_TEMPLATE = '【新邮件通知】\n业务线：{{businessLine}}\n邮件数量：{{count}}封';
const ANALYSIS_TEMPLATE = '【高峰分析】\n业务线：{{businessLine}}\n{{analysisCoverage}}\n{{analysisConclusion}}';

const COMMON_STATISTICS_VARIABLES: BotNotificationTemplateVariable[] = [
    ['userCount', '已识别用户数'],
    ['repeatUserCount', '多封邮件用户数'],
    ['repeatUserEmailCount', '多封用户邮件数'],
    ['additionalEmailCount', '首封以外邮件数'],
    ['unknownSenderEmailCount', '未识别发件人邮件数'],
    ['userCoverage', '发件人识别覆盖量'],
    ['userSummary', '用户统计摘要'],
    ['repeatUserBreakdown', '多封用户分布'],
].map(([key, label]) => ({ key, label, token: `{{${key}}}`, required: false, example: '示例统计' }));

const ANALYSIS_STATISTICS_VARIABLES: BotNotificationTemplateVariable[] = [
    ['dominantUserCount', '主要问题用户数'],
    ['issueUserBreakdown', '问题用户分布'],
    ['issueUserDetails', '问题用户明细'],
].map(([key, label]) => ({ key, label, token: `{{${key}}}`, required: false, example: '示例统计' }));

const STATISTICS_BASE_TEMPLATE = `${BASE_TEMPLATE}\n${COMMON_STATISTICS_VARIABLES.map(variable => variable.token).join('\n')}`;
const STATISTICS_ANALYSIS_TEMPLATE = `${ANALYSIS_TEMPLATE}\n${COMMON_STATISTICS_VARIABLES.concat(ANALYSIS_STATISTICS_VARIABLES).map(variable => variable.token).join('\n')}`;

const settings: BotNotificationSettings = {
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
            defaultTemplate: BASE_TEMPLATE,
            variables: [
                { key: 'businessLine', token: '{{businessLine}}', label: '业务线', required: true, example: 'ALPHA' },
                { key: 'count', token: '{{count}}', label: '邮件数量', required: true, example: '17' },
            ],
            limits: { templateCharacters: 2000, renderedCharacters: 4096 },
        },
        analysis: {
            defaultTemplate: ANALYSIS_TEMPLATE,
            variables: [
                { key: 'businessLine', token: '{{businessLine}}', label: '业务线', required: true, example: 'ALPHA' },
                { key: 'analysisCoverage', token: '{{analysisCoverage}}', label: '分析覆盖量', required: true, example: '17/17' },
                { key: 'analysisConclusion', token: '{{analysisConclusion}}', label: '分析结论', required: true, example: '咨询集中' },
            ],
            limits: { templateCharacters: 2000, renderedCharacters: 4096 },
        },
    },
};

const businessLines: BotNotificationBusinessLine[] = [
    { id: 101, externalCode: 'ALPHA', displayName: 'Acme', operational: true },
    { id: 102, externalCode: 'BETA', displayName: 'Example Product', operational: true },
];

const robot: BotNotificationRobot = {
    id: '42',
    name: '运营通知群',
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
        message: { bodyTemplate: BASE_TEMPLATE },
        analysis: {
            threshold: 15,
            primary: { providerId: 'provider-a', model: 'model-a' },
            fallback: { providerId: null, model: null },
            messageTemplate: ANALYSIS_TEMPLATE,
        },
    },
    activeVersion: {
        baseEnabled: true,
        id: '77',
        configVersion: '6',
        effectiveFromWindow: '2026-09-07T09:00:00.000Z',
        scope: { mode: 'all', accountIds: [] },
        message: { bodyTemplate: '旧基础模板 {{businessLine}} {{count}}' },
        analysis: {
            threshold: 20,
            primary: { providerId: 'provider-a', model: 'model-a' },
            fallback: { providerId: null, model: null },
            messageTemplate: '旧分析模板 {{analysisConclusion}}',
        },
    },
    effectiveAt: '2026-09-07T12:00:00.000Z',
    lastDelivery: {
        id: '500',
        batchId: '300',
        robotId: '42',
        robotName: '运营通知群',
        groupNote: '晚班值守',
        accountId: 101,
        businessLine: 'ALPHA',
        windowStartedAt: '2026-09-07T09:00:00.000Z',
        windowClosedAt: '2026-09-07T10:00:00.000Z',
        messageType: 'analysis',
        status: 'unknown',
        attempts: 1,
        maxAttempts: 5,
        nextRunAt: null,
        createdAt: '2026-09-07T10:00:10.000Z',
        updatedAt: '2026-09-07T10:00:30.000Z',
        sentAt: null,
        lastHttpStatus: 504,
        lastProviderCode: null,
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_TIMEOUT',
        lastProviderInfo: 'timeout',
        analysis: {
            id: '900',
            status: 'succeeded',
            progressPhase: 'reduce',
            nextWorkIndex: 12,
            sourceEmailCount: 17,
            analyzedEmailCount: 17,
            modelUsed: 'model-a',
            providerUsed: 'provider-a',
            progressUpdatedAt: '2026-09-07T10:00:20.000Z',
            lastErrorCode: null,
        },
    },
    lastTest: null,
};

function makeTestRecord(status: BotNotificationStatus, requestId = 'a8d96ff0-26e2-49ec-85b1-0a84c2fe5c33'): BotNotificationTestRecord {
    return {
        id: '901',
        requestId,
        robotId: '42',
        messageType: 'analysis',
        status,
        requestStartedAt: '2026-09-07T10:31:00.000Z',
        finishedAt: status === 'pending' ? null : '2026-09-07T10:31:12.000Z',
        lastHttpStatus: status === 'unknown' ? 504 : status === 'failed' ? 500 : 200,
        lastProviderCode: null,
        lastErrorCode: status === 'success' || status === 'pending' ? null : 'BOT_NOTIFICATION_PROVIDER_TIMEOUT',
        lastProviderInfo: status === 'success' || status === 'pending' ? null : 'timeout',
    };
}

function mockRobotApis(robotOverride: BotNotificationRobot): void {
    vi.mocked(api.getBotNotificationRobots).mockResolvedValue({ items: [robotOverride], nextCursor: 'next-robots', total: 1 });
    vi.mocked(api.getBotNotificationRobot).mockResolvedValue(robotOverride);
    vi.mocked(api.getBotNotificationDeliveries).mockResolvedValue({ items: robotOverride.lastDelivery ? [robotOverride.lastDelivery] : [], nextCursor: null, total: robotOverride.lastDelivery ? 1 : 0 });
}

function mockStatisticsSettings(): void {
    const distribution = {
        key: 'issueBreakdown', token: '{{issueBreakdown}}', label: '问题分布',
        required: true, requiredAlternatives: ['issueUserBreakdown'], example: '咨询 17',
    };
    vi.mocked(api.getBotNotificationSettings).mockResolvedValue({
        ...settings,
        templates: {
            base: {
                ...settings.templates.base,
                variables: [...settings.templates.base.variables, ...COMMON_STATISTICS_VARIABLES],
            },
            analysis: {
                ...settings.templates.analysis,
                defaultTemplate: `${ANALYSIS_TEMPLATE}\n{{issueBreakdown}}`,
                variables: [...settings.templates.analysis.variables, distribution, ...COMMON_STATISTICS_VARIABLES, ...ANALYSIS_STATISTICS_VARIABLES],
            },
        },
    });
    mockRobotApis({
        ...robot,
        savedVersion: {
            ...robot.savedVersion!,
            analysis: { ...robot.savedVersion!.analysis, messageTemplate: `${ANALYSIS_TEMPLATE}\n{{issueBreakdown}}` },
        },
    });
}

async function openRobotEditor(): Promise<void> {
    render(<BotNotificationConfig />);
    await screen.findByText('运营通知群');
    fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
    await screen.findByLabelText('基础消息');
}

function mockPageApis(robotOverride: BotNotificationRobot = robot) {
    vi.spyOn(api, 'getBotNotificationSettings').mockResolvedValue(settings);
    vi.spyOn(api, 'getBotNotificationBusinessLines').mockResolvedValue(businessLines);
    vi.spyOn(api, 'getBotNotificationRobots').mockResolvedValue({ items: [robotOverride], nextCursor: 'next-robots', total: 1 });
    vi.spyOn(api, 'getBotNotificationRobot').mockResolvedValue(robotOverride);
    vi.spyOn(api, 'getBotNotificationDeliveries').mockResolvedValue({ items: [robotOverride.lastDelivery!], nextCursor: null, total: 1 });
    vi.spyOn(api, 'getBotNotificationAiModels').mockResolvedValue([{ id: 'provider-a', name: 'Provider A', models: ['model-a'] }]);
    vi.spyOn(api, 'previewBotNotification').mockImplementation(async (kind, template) => ({
        text: `${kind === 'base' ? '基础预览' : '分析预览'}：${template}`,
        characterCount: Array.from(template).length,
        sample: null,
    }));
    vi.spyOn(api, 'updateBotNotificationRobot').mockResolvedValue({ ...robotOverride, configVersion: '8' });
    vi.spyOn(api, 'createBotNotificationRobot').mockResolvedValue({ ...robotOverride, id: '43', name: '运营通知群 副本', enabled: false });
    vi.spyOn(api, 'deleteBotNotificationRobot').mockResolvedValue({ id: robotOverride.id, deletedAt: '2026-09-07T10:40:00.000Z', cancelledDeliveryCount: 2 });
    vi.spyOn(api, 'testBotNotificationRobot').mockResolvedValue({
        ...makeTestRecord('unknown'),
        robotId: robotOverride.id,
    });
    vi.spyOn(api, 'getBotNotificationRobotTest').mockResolvedValue(makeTestRecord('success'));
    vi.spyOn(api, 'updateBotNotificationSettings').mockResolvedValue({ ...settings, enabled: false, configVersion: '10' });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
}

function robotWithSelectedScope(accountIds: number[], enabled = true): BotNotificationRobot {
    return {
        ...robot,
        enabled,
        savedVersion: robot.savedVersion ? {
            ...robot.savedVersion,
            scope: { mode: 'selected', accountIds },
        } : null,
        activeVersion: null,
    };
}

function conflictLatestRobot(): BotNotificationRobot {
    return {
        ...robot,
        name: '运营通知群 当前',
        note: '日班接手',
        enabled: false,
        aiEnabled: false,
        configVersion: '8',
        activationEpoch: '4',
        analysisEpoch: '5',
        credentialVersion: '6',
        webhook: { configured: true, masked: 'https://hooks.example.com/services/****efgh' },
        signingSecretConfigured: false,
        credentialState: 'invalid',
        savedVersion: robot.savedVersion ? {
            ...robot.savedVersion,
            configVersion: '8',
            scope: { mode: 'all', accountIds: [] },
            message: { bodyTemplate: '当前基础 {{businessLine}} {{count}}' },
            analysis: {
                threshold: 30,
                primary: { providerId: 'provider-a', model: 'model-a' },
                fallback: { providerId: null, model: null },
                messageTemplate: '当前分析 {{analysisCoverage}} {{analysisConclusion}}',
            },
        } : null,
        activeVersion: null,
        effectiveAt: '2026-09-07T13:00:00.000Z',
        updatedAt: '2026-09-07T11:45:00.000Z',
    };
}

async function openRobotConflictWithDraft(latestRobot: BotNotificationRobot = conflictLatestRobot()): Promise<HTMLInputElement> {
    vi.mocked(api.updateBotNotificationRobot).mockRejectedValueOnce(new BotNotificationApiError(
        '机器人配置已被其他管理员更新，请重新加载后再保存。',
        409,
        'ROBOT_CONFIG_CONFLICT',
    ));
    vi.mocked(api.getBotNotificationRobot).mockResolvedValueOnce(robot).mockResolvedValueOnce(latestRobot);

    render(<BotNotificationConfig />);
    await screen.findByText('运营通知群');
    fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
    await screen.findByText('已保存版本 v7');

    const noteInput = screen.getByLabelText('群备注') as HTMLInputElement;
    fireEvent.change(noteInput, { target: { value: '夜班升级群' } });
    fireEvent.change(screen.getByLabelText('Webhook 地址'), { target: { value: 'https://example.invalid/secret-hook' } });
    fireEvent.change(screen.getByLabelText('签名密钥'), { target: { value: 'super-secret-signing-key' } });
    fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

    expect(await screen.findByText('机器人配置已被其他管理员更新，请重新加载后再保存。')).toBeTruthy();
    return noteInput;
}

async function openSavedRobotAndSendAnalysisTest(): Promise<void> {
    render(<BotNotificationConfig />);
    await screen.findByText('运营通知群');
    fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
    await screen.findByText('已保存版本 v7');
    fireEvent.click(screen.getByRole('button', { name: '发送测试' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /高峰分析测试/ }));
}

function noticeForText(text: string): Element | null {
    return screen.getByText(text).closest('.bot-notification-notice');
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((innerResolve, innerReject) => {
        resolve = innerResolve;
        reject = innerReject;
    });
    return { promise, resolve, reject };
}

beforeEach(() => {
    mockPageApis();
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('BotNotificationConfig multi-robot page', () => {
    it('accepts the alternative distribution token and marks both choices using settings metadata', async () => {
        mockStatisticsSettings();
        await openRobotEditor();
        const analysis = screen.getByLabelText('高峰分析消息') as HTMLTextAreaElement;
        fireEvent.change(analysis, { target: { value: STATISTICS_ANALYSIS_TEMPLATE } });

        expect(screen.queryByText(/缺少必填变量/)).toBeNull();
        for (const label of ['问题分布', '问题用户分布']) {
            const button = screen.getByRole('button', { name: `插入${label}变量` });
            expect(within(button).getByLabelText('必填组，任选其一')).toBeTruthy();
            expect(button.title).toContain('问题分布 / 问题用户分布');
        }
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));
        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            message: { bodyTemplate: BASE_TEMPLATE },
            analysis: expect.objectContaining({ messageTemplate: STATISTICS_ANALYSIS_TEMPLATE }),
        }), expect.any(Object)));
        expect(api.testBotNotificationRobot).not.toHaveBeenCalled();
    });

    it('rejects both distribution tokens missing without relaxing other required variables', async () => {
        mockStatisticsSettings();
        await openRobotEditor();
        const analysis = screen.getByLabelText('高峰分析消息');
        fireEvent.change(analysis, { target: { value: ANALYSIS_TEMPLATE } });
        expect(screen.getByText('缺少必填变量：问题分布 / 问题用户分布。')).toBeTruthy();
        expect((screen.getByRole('button', { name: '保存机器人' }) as HTMLButtonElement).disabled).toBe(true);

        fireEvent.change(analysis, { target: { value: '{{issueUserBreakdown}}' } });
        expect(screen.getByText('缺少必填变量：业务线、分析覆盖量、分析结论。')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));
        expect(api.updateBotNotificationRobot).not.toHaveBeenCalled();
    });

    it.each(['base', 'analysis'] as const)('opts %s statistics in and out without changing the other template or notification modes', async kind => {
        mockStatisticsSettings();
        await openRobotEditor();
        const base = screen.getByLabelText('基础消息') as HTMLTextAreaElement;
        const analysis = screen.getByLabelText('高峰分析消息') as HTMLTextAreaElement;
        const originalAnalysis = analysis.value;
        const target = kind === 'base' ? base : analysis;
        const original = target.value;
        const variables = kind === 'base' ? COMMON_STATISTICS_VARIABLES : COMMON_STATISTICS_VARIABLES.concat(ANALYSIS_STATISTICS_VARIABLES);
        const list = screen.getByLabelText(`${kind === 'base' ? '基础消息' : '高峰分析消息'}可用变量`);
        for (const variable of variables) {
            target.setSelectionRange(target.value.length, target.value.length);
            fireEvent.click(within(list).getByRole('button', { name: `插入${variable.label}变量` }));
        }
        const selected = original + variables.map(variable => variable.token).join('');
        expect(target.value).toBe(selected);
        expect(kind === 'base' ? analysis.value : base.value).toBe(kind === 'base' ? originalAnalysis : BASE_TEMPLATE);
        await waitFor(() => expect(api.previewBotNotification).toHaveBeenCalledWith(kind, selected, expect.any(Object)));
        expect(screen.queryByText(/缺少必填变量/)).toBeNull();

        fireEvent.change(target, { target: { value: original } });
        await waitFor(() => expect(api.previewBotNotification).toHaveBeenLastCalledWith(kind, original, expect.any(Object)));
        expect(base.value).toBe(BASE_TEMPLATE);
        expect(analysis.value).toBe(originalAnalysis);
        expect((screen.getByRole('switch', { name: '基础通知' }) as HTMLInputElement).checked).toBe(true);
        expect((screen.getByRole('switch', { name: '高峰 AI 分析' }) as HTMLInputElement).checked).toBe(true);
        expect(api.updateBotNotificationRobot).not.toHaveBeenCalled();
        expect(api.testBotNotificationRobot).not.toHaveBeenCalled();
    });

    it('offers common optional metadata in both editors and AI-only metadata only in analysis', async () => {
        mockStatisticsSettings();
        await openRobotEditor();
        const base = screen.getByLabelText('基础消息可用变量');
        const analysis = screen.getByLabelText('高峰分析消息可用变量');
        for (const variable of COMMON_STATISTICS_VARIABLES) {
            for (const list of [base, analysis]) {
                const button = within(list).getByRole('button', { name: `插入${variable.label}变量` });
                expect(within(button).queryByLabelText(/必填/)).toBeNull();
            }
        }
        for (const variable of ANALYSIS_STATISTICS_VARIABLES) {
            expect(within(base).queryByRole('button', { name: `插入${variable.label}变量` })).toBeNull();
            expect(within(analysis).getByRole('button', { name: `插入${variable.label}变量` })).toBeTruthy();
        }
    });

    it('preserves full statistics templates through conflict inspection and an explicit draft override', async () => {
        mockStatisticsSettings();
        const latestRobot = conflictLatestRobot();
        latestRobot.savedVersion!.analysis.messageTemplate = `${ANALYSIS_TEMPLATE}\n{{issueBreakdown}}`;
        vi.mocked(api.updateBotNotificationRobot).mockRejectedValueOnce(new BotNotificationApiError('配置版本冲突', 409, 'ROBOT_CONFIG_CONFLICT'));
        await openRobotEditor();
        fireEvent.change(screen.getByLabelText('基础消息'), { target: { value: STATISTICS_BASE_TEMPLATE } });
        fireEvent.change(screen.getByLabelText('高峰分析消息'), { target: { value: STATISTICS_ANALYSIS_TEMPLATE } });
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));
        await screen.findByText('配置版本冲突');

        vi.mocked(api.getBotNotificationRobot).mockResolvedValue(latestRobot);
        fireEvent.click(screen.getByRole('button', { name: '查看当前版本' }));
        await screen.findByText('当前版本 v8');
        const panel = screen.getByLabelText('当前版本对比');
        const templateCells = within(panel).getAllByRole('cell').map(cell => cell.textContent);
        expect(templateCells).toContain(STATISTICS_BASE_TEMPLATE);
        expect(templateCells).toContain(STATISTICS_ANALYSIS_TEMPLATE);
        expect((screen.getByLabelText('基础消息') as HTMLTextAreaElement).value).toBe(STATISTICS_BASE_TEMPLATE);
        expect((screen.getByLabelText('高峰分析消息') as HTMLTextAreaElement).value).toBe(STATISTICS_ANALYSIS_TEMPLATE);
        fireEvent.click(screen.getByRole('button', { name: '以草稿覆盖最新配置' }));
        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenLastCalledWith('42', expect.objectContaining({
            expectedConfigVersion: '8',
            message: { bodyTemplate: STATISTICS_BASE_TEMPLATE },
            analysis: expect.objectContaining({ messageTemplate: STATISTICS_ANALYSIS_TEMPLATE }),
        }), expect.any(Object)));
    });

    it('copies complete saved statistics templates into the create payload without enabling either display mode', async () => {
        mockStatisticsSettings();
        mockRobotApis({
            ...robot,
            aiEnabled: false,
            savedVersion: {
                ...robot.savedVersion!,
                baseEnabled: false,
                message: { bodyTemplate: STATISTICS_BASE_TEMPLATE },
                analysis: { ...robot.savedVersion!.analysis, messageTemplate: STATISTICS_ANALYSIS_TEMPLATE },
            },
        });
        render(<BotNotificationConfig />);
        fireEvent.click(await screen.findByRole('button', { name: '复制运营通知群' }));
        await screen.findByDisplayValue('运营通知群 副本');
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));
        await waitFor(() => expect(api.createBotNotificationRobot).toHaveBeenCalled());
        const payload = vi.mocked(api.createBotNotificationRobot).mock.calls[0][0];
        expect(payload).toMatchObject({
            enabled: false,
            baseEnabled: false,
            message: { bodyTemplate: STATISTICS_BASE_TEMPLATE },
            analysis: { enabled: false, messageTemplate: STATISTICS_ANALYSIS_TEMPLATE },
        });
        expect(payload).not.toHaveProperty('webhookUrl');
        expect(payload).not.toHaveProperty('signingSecret');
        expect(api.testBotNotificationRobot).not.toHaveBeenCalled();
    });

    it('loads the robot list with settings and shows unknown delivery evidence without exposing credentials', async () => {
        render(<BotNotificationConfig />);

        expect(await screen.findByText('运营通知群')).toBeTruthy();
        expect(screen.getByText('服务已开启')).toBeTruthy();
        expect(screen.getByText('ALPHA')).toBeTruthy();
        expect(screen.getByText('回执不确定')).toBeTruthy();
        expect(screen.getByText('Provider A / model-a')).toBeTruthy();
        expect(screen.queryByText(/real-token|signingSecret|timeout raw/i)).toBeNull();
    });

    it('keeps operational copy free of implementation terms in list and detail views', async () => {
        render(<BotNotificationConfig />);
        expect(await screen.findByText('运营通知群')).toBeTruthy();

        expect(screen.getAllByText(/Asia\/Shanghai/).length).toBeGreaterThan(0);
        expect(screen.getByRole('button', { name: '刷新机器人列表' })).toBeTruthy();
        expect(screen.queryByText(/游标|服务端|requestId|软删除|服务器|默认按/)).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        await screen.findByText('模板预览已校验');

        expect(screen.queryByText(/游标|服务端|requestId|软删除|服务器|默认按/)).toBeNull();
        expect(screen.getByRole('button', { name: '刷新投递记录' })).toBeTruthy();
    });

    it('applies search, status, business-line filters and keyset pagination', async () => {
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.change(screen.getByLabelText('搜索机器人'), { target: { value: '晚班' } });
        fireEvent.change(screen.getByLabelText('状态筛选'), { target: { value: 'enabled' } });
        fireEvent.change(screen.getByLabelText('业务线筛选'), { target: { value: '101' } });
        fireEvent.click(screen.getByRole('button', { name: '筛选' }));

        await waitFor(() => expect(api.getBotNotificationRobots).toHaveBeenLastCalledWith({
            q: '晚班',
            status: 'enabled',
            businessLineId: 101,
            limit: 20,
        }, expect.any(Object)));

        fireEvent.click(screen.getByRole('button', { name: '下一页' }));
        await waitFor(() => expect(api.getBotNotificationRobots).toHaveBeenLastCalledWith({
            q: '晚班',
            status: 'enabled',
            businessLineId: 101,
            cursor: 'next-robots',
            limit: 20,
        }, expect.any(Object)));
    });

    it('keeps dirty robot drafts local, saves with expectedConfigVersion, and preserves drafts on 409', async () => {
        vi.mocked(api.updateBotNotificationRobot).mockRejectedValueOnce(new BotNotificationApiError(
            '机器人配置已被其他管理员更新，请重新加载后再保存。',
            409,
            'ROBOT_CONFIG_CONFLICT',
        ));
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        expect(await screen.findByText('已保存版本 v7')).toBeTruthy();
        expect(screen.getByText('当前生效版本 v6')).toBeTruthy();

        const noteInput = screen.getByLabelText('群备注') as HTMLInputElement;
        fireEvent.change(noteInput, { target: { value: '夜班升级群' } });
        expect((screen.getByRole('button', { name: '发送测试' }) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        expect(await screen.findByText('机器人配置已被其他管理员更新，请重新加载后再保存。')).toBeTruthy();
        expect(noteInput.value).toBe('夜班升级群');
        expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            expectedConfigVersion: '7',
            note: '夜班升级群',
        }), expect.any(Object));
    });

    it('views the latest robot version after 409 without resetting or saving the local draft', async () => {
        const noteInput = await openRobotConflictWithDraft();

        fireEvent.click(screen.getByRole('button', { name: '查看当前版本' }));

        expect(await screen.findByText('当前版本 v8')).toBeTruthy();
        expect(noteInput.value).toBe('夜班升级群');
        expect(screen.getByText('草稿仍保留，选择下一步前不会改动。')).toBeTruthy();
        expect(api.getBotNotificationRobot).toHaveBeenLastCalledWith('42', expect.any(Object));
        expect(api.updateBotNotificationRobot).toHaveBeenCalledTimes(1);

        const panel = screen.getByLabelText('当前版本对比');
        expect(within(panel).getByText('运营通知群 当前')).toBeTruthy();
        expect(within(panel).getByText('日班接手')).toBeTruthy();
        expect(within(panel).getByText('当前基础 {{businessLine}} {{count}}')).toBeTruthy();
        expect(within(panel).getByText('当前分析 {{analysisCoverage}} {{analysisConclusion}}')).toBeTruthy();
        expect(within(panel).getByText('已配置 · v5')).toBeTruthy();
        expect(within(panel).getByText('异常 · v6')).toBeTruthy();
        expect(within(panel).queryByText(/secret-hook|super-secret-signing-key/)).toBeNull();
    });

    it('loads the latest robot version only after explicit confirmation', async () => {
        const noteInput = await openRobotConflictWithDraft();
        fireEvent.click(screen.getByRole('button', { name: '查看当前版本' }));
        await screen.findByText('当前版本 v8');

        vi.mocked(window.confirm).mockReturnValueOnce(false);
        fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
        expect(noteInput.value).toBe('夜班升级群');
        expect(screen.getByText('当前版本 v8')).toBeTruthy();

        vi.mocked(window.confirm).mockReturnValueOnce(true);
        fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));

        expect(await screen.findByDisplayValue('日班接手')).toBeTruthy();
        expect(screen.getByText('已载入当前版本，原草稿已丢弃。')).toBeTruthy();
        expect(api.updateBotNotificationRobot).toHaveBeenCalledTimes(1);
    });

    it('overwrites the latest robot version from the draft and keeps the draft on another 409', async () => {
        const noteInput = await openRobotConflictWithDraft();
        fireEvent.click(screen.getByRole('button', { name: '查看当前版本' }));
        await screen.findByText('当前版本 v8');

        vi.mocked(api.updateBotNotificationRobot).mockRejectedValueOnce(new BotNotificationApiError(
            '当前版本又被更新，请重新查看后再覆盖。',
            409,
            'ROBOT_CONFIG_CONFLICT',
        ));
        fireEvent.click(screen.getByRole('button', { name: '以草稿覆盖最新配置' }));

        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledTimes(2));
        expect(api.updateBotNotificationRobot).toHaveBeenLastCalledWith('42', expect.objectContaining({
            expectedConfigVersion: '8',
            note: '夜班升级群',
        }), expect.any(Object));
        expect(await screen.findByText('当前版本又被更新，请重新查看后再覆盖。')).toBeTruthy();
        expect(noteInput.value).toBe('夜班升级群');
        expect(screen.queryByText('机器人已保存。')).toBeNull();
    });

    it('tests a saved robot with explicit target/version/type and treats HTTP 200 unknown as uncertain', async () => {
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');
        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        await screen.findByText('已保存版本 v7');

        fireEvent.click(screen.getByRole('button', { name: '发送测试' }));
        fireEvent.click(screen.getByRole('menuitem', { name: /高峰分析测试/ }));

        await waitFor(() => expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('运营通知群')));
        expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('已保存版本 v7'));
        expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('高峰分析'));
        await waitFor(() => expect(api.testBotNotificationRobot).toHaveBeenCalledWith('42', {
            expectedConfigVersion: '7',
            messageType: 'analysis',
            requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        }, expect.any(Object)));
        expect(await screen.findByText('测试回执不确定')).toBeTruthy();
    });

    it.each([
        ['success', '测试发送成功', 'success'],
        ['failed', '测试发送失败', 'error'],
        ['unknown', '测试回执不确定', 'warning'],
        ['pending', '测试处理中', 'pending'],
    ] as const)('renders HTTP 200 %s test feedback with %s tone', async (status, label, tone) => {
        vi.mocked(api.testBotNotificationRobot).mockImplementationOnce(async (_id, payload) => makeTestRecord(status, payload.requestId));
        if (status === 'pending') {
            vi.mocked(api.getBotNotificationRobotTest).mockReturnValueOnce(new Promise(() => undefined));
        }

        await openSavedRobotAndSendAnalysisTest();

        expect(await screen.findByText(label)).toBeTruthy();
        const notice = noticeForText(label);
        expect(notice?.classList.contains(tone)).toBe(true);
        expect(notice?.classList.contains('success')).toBe(tone === 'success');
    });

    it('recovers pending tests through read-only history with the original request id', async () => {
        vi.mocked(api.testBotNotificationRobot).mockImplementationOnce(async (_id, payload) => makeTestRecord('pending', payload.requestId));
        vi.mocked(api.getBotNotificationRobotTest).mockImplementationOnce(async (_id, requestId) => makeTestRecord('success', requestId));

        await openSavedRobotAndSendAnalysisTest();

        await waitFor(() => expect(api.getBotNotificationRobotTest).toHaveBeenCalled());
        const postedRequestId = vi.mocked(api.testBotNotificationRobot).mock.calls[0][1].requestId;
        expect(api.getBotNotificationRobotTest).toHaveBeenCalledWith('42', postedRequestId, expect.any(Object));
        expect(api.testBotNotificationRobot).toHaveBeenCalledTimes(1);
        expect(await screen.findByText('测试发送成功')).toBeTruthy();
    });

    it('recovers network-uncertain test POSTs through read-only history without automatic reposting', async () => {
        let requestId = '';
        vi.mocked(api.testBotNotificationRobot).mockImplementationOnce(async (_id, payload) => {
            requestId = payload.requestId;
            throw new TypeError('Failed to fetch');
        });
        vi.mocked(api.getBotNotificationRobotTest).mockImplementationOnce(async (_id, recoveredRequestId) => makeTestRecord('unknown', recoveredRequestId));

        await openSavedRobotAndSendAnalysisTest();

        await waitFor(() => expect(api.getBotNotificationRobotTest).toHaveBeenCalledWith('42', requestId, expect.any(Object)));
        expect(api.testBotNotificationRobot).toHaveBeenCalledTimes(1);
        expect(await screen.findByText('测试回执不确定')).toBeTruthy();
        expect(noticeForText('测试回执不确定')?.classList.contains('warning')).toBe(true);
    });

    it.each([
        ['missing credentials', { credentialState: 'missing', webhook: { configured: false, masked: null }, signingSecretConfigured: false }],
        ['invalid credentials', { credentialState: 'invalid', webhook: { configured: true, masked: 'https://hooks.example.com/services/****bad' }, signingSecretConfigured: true }],
        ['missing webhook', { credentialState: 'configured', webhook: { configured: false, masked: null }, signingSecretConfigured: true }],
    ] as const)('blocks tests for saved robots with %s', async (_label, override) => {
        mockRobotApis({ ...robot, ...override, enabled: false, testCooldownUntil: null });
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        await screen.findByText('已保存版本 v7');

        const testButton = screen.getByRole('button', { name: '发送测试' }) as HTMLButtonElement;
        expect(testButton.disabled).toBe(true);
        fireEvent.click(testButton);

        expect(api.testBotNotificationRobot).not.toHaveBeenCalled();
    });

    it('requires full credential replacement before saving an enabled invalid-credential robot', async () => {
        mockRobotApis({
            ...robot,
            credentialState: 'invalid',
            webhook: { configured: true, masked: 'https://hooks.example.com/services/****bad' },
            signingSecretConfigured: true,
        });
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        fireEvent.change(await screen.findByLabelText('群备注'), { target: { value: '凭据异常待处理' } });
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        expect(await screen.findByText('凭据异常，启用前需要重新填写 Webhook 地址。')).toBeTruthy();
        expect(screen.getByText('凭据异常，启用前需要重新填写签名密钥。')).toBeTruthy();
        expect(api.updateBotNotificationRobot).not.toHaveBeenCalled();
    });

    it('allows safely disabling an invalid-credential robot without replacing credentials', async () => {
        mockRobotApis({
            ...robot,
            credentialState: 'invalid',
            webhook: { configured: true, masked: 'https://hooks.example.com/services/****bad' },
            signingSecretConfigured: true,
        });
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        fireEvent.click(await screen.findByRole('switch', { name: '机器人启用' }));
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            expectedConfigVersion: '7',
            enabled: false,
        }), expect.any(Object)));
        const payload = vi.mocked(api.updateBotNotificationRobot).mock.calls[0][1];
        expect(payload).not.toHaveProperty('webhookUrl');
        expect(payload).not.toHaveProperty('signingSecret');
    });

    it('shows test cooldown countdown and blocks only the test action', async () => {
        mockRobotApis({
            ...robot,
            testCooldownUntil: new Date(Date.now() + 65_000).toISOString(),
        });
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));

        expect(await screen.findByText(/测试冷却中，约 \d+ 秒后可重试。/)).toBeTruthy();
        expect((screen.getByRole('button', { name: '发送测试' }) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.change(screen.getByLabelText('群备注'), { target: { value: '冷却期间仍可保存' } });
        expect((screen.getByRole('button', { name: '保存机器人' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('allows testing a saved disabled robot when global notifications and credentials are valid', async () => {
        mockRobotApis({ ...robot, enabled: false, testCooldownUntil: null });
        vi.mocked(api.testBotNotificationRobot).mockImplementationOnce(async (_id, payload) => makeTestRecord('success', payload.requestId));
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        await screen.findByText('已保存版本 v7');
        fireEvent.click(screen.getByRole('button', { name: '发送测试' }));
        fireEvent.click(screen.getByRole('menuitem', { name: /高峰分析测试/ }));

        await waitFor(() => expect(api.testBotNotificationRobot).toHaveBeenCalled());
    });

    it('shows robot detail load failures with error tone', async () => {
        vi.mocked(api.getBotNotificationRobot).mockRejectedValueOnce(new BotNotificationApiError(
            '机器人详情读取失败。',
            500,
            'ROBOT_DETAIL_FAILED',
        ));
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));

        expect(await screen.findByText('机器人详情读取失败。')).toBeTruthy();
        const notice = noticeForText('机器人详情读取失败。');
        expect(notice?.classList.contains('error')).toBe(true);
        expect(notice?.classList.contains('success')).toBe(false);
    });

    it('keeps the robot row and shows error tone when deletion fails', async () => {
        const pendingDelete = deferred<Awaited<ReturnType<typeof api.deleteBotNotificationRobot>>>();
        vi.mocked(api.deleteBotNotificationRobot).mockReturnValueOnce(pendingDelete.promise);
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '删除运营通知群' }));
        const confirmButton = screen.getByRole('button', { name: '确认删除运营通知群' }) as HTMLButtonElement;
        fireEvent.click(confirmButton);

        await waitFor(() => expect(api.deleteBotNotificationRobot).toHaveBeenCalledWith('42', '7'));
        await waitFor(() => expect(confirmButton.disabled).toBe(true));
        expect(screen.getByRole('button', { name: '配置运营通知群' })).toBeTruthy();

        pendingDelete.reject(new BotNotificationApiError('删除机器人失败，请稍后再试。', 500, 'ROBOT_DELETE_FAILED'));

        expect(await screen.findByText('删除机器人失败，请稍后再试。')).toBeTruthy();
        expect(screen.getByRole('button', { name: '配置运营通知群' })).toBeTruthy();
        const notice = noticeForText('删除机器人失败，请稍后再试。');
        expect(notice?.classList.contains('error')).toBe(true);
        expect(notice?.classList.contains('success')).toBe(false);
    });

    it('copies only non-sensitive saved fields and leaves copied credentials blank', async () => {
        mockRobotApis({ ...robot, savedVersion: { ...robot.savedVersion!, baseEnabled: false } });
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '复制运营通知群' }));
        expect(await screen.findByDisplayValue('运营通知群 副本')).toBeTruthy();
        expect((screen.getByLabelText('Webhook 地址') as HTMLInputElement).value).toBe('');
        expect((screen.getByLabelText('签名密钥') as HTMLInputElement).value).toBe('');
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        await waitFor(() => expect(api.createBotNotificationRobot).toHaveBeenCalled());
        const payload = vi.mocked(api.createBotNotificationRobot).mock.calls[0][0];
        expect(payload).toMatchObject({
            name: '运营通知群 副本',
            enabled: false,
            baseEnabled: false,
            scope: { mode: 'selected', accountIds: [101] },
            message: { bodyTemplate: BASE_TEMPLATE },
        });
        expect(payload).not.toHaveProperty('webhook');
        expect(payload).not.toHaveProperty('webhookUrl');
        expect(payload).not.toHaveProperty('signingSecret');
        expect(payload).not.toHaveProperty('credentialState');
    });

    it('saves only-AI notifications while keeping the robot master enabled', async () => {
        render(<BotNotificationConfig />);
        fireEvent.click(await screen.findByRole('button', { name: '配置运营通知群' }));
        const master = await screen.findByRole('switch', { name: '机器人启用' }) as HTMLInputElement;
        const analysis = screen.getByRole('switch', { name: '高峰 AI 分析' }) as HTMLInputElement;
        fireEvent.click(screen.getByRole('switch', { name: '基础通知' }));
        expect(master.checked).toBe(true);
        expect(analysis.checked).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));
        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            enabled: true,
            baseEnabled: false,
            analysis: expect.objectContaining({ enabled: true }),
        }), expect.objectContaining({ signal: expect.any(AbortSignal) })));
    });

    it('validates enabled new robots locally before submitting credentials or scope', async () => {
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '新增机器人' }));
        fireEvent.change(await screen.findByLabelText('机器人名称'), { target: { value: '新通知群' } });
        fireEvent.click(screen.getByRole('switch', { name: '机器人启用' }));
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        expect(await screen.findByText('启用前至少选择一个业务线。')).toBeTruthy();
        expect(screen.getByText('启用前需要先保存 Webhook 地址。')).toBeTruthy();
        expect(screen.queryByText('启用前需要先保存签名密钥。')).toBeNull();
        expect(api.createBotNotificationRobot).not.toHaveBeenCalled();
    });

    it('allows enabling and testing a robot without a signing secret when webhook is configured', async () => {
        mockRobotApis({ ...robot, enabled: false, signingSecretConfigured: false, testCooldownUntil: null });
        vi.mocked(api.testBotNotificationRobot).mockImplementationOnce(async (_id, payload) => makeTestRecord('success', payload.requestId));
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        await screen.findByText('已保存版本 v7');
        expect((screen.getByRole('button', { name: '发送测试' }) as HTMLButtonElement).disabled).toBe(false);
        fireEvent.click(screen.getByRole('switch', { name: '机器人启用' }));
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            enabled: true,
        }), expect.any(Object)));
    });

    it('allows clearing a saved signing secret to switch an existing signed robot to unsigned mode', async () => {
        mockRobotApis({ ...robot, enabled: true, signingSecretConfigured: true });
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        await screen.findByText('已保存版本 v7');
        fireEvent.click(screen.getByLabelText('清除已保存签名密钥（切换为无签名模式）'));
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            expectedConfigVersion: '7',
            enabled: true,
            clearSigningSecret: true,
        }), expect.any(Object)));
        const submitted = vi.mocked(api.updateBotNotificationRobot).mock.calls.at(-1)?.[1];
        expect(submitted).not.toHaveProperty('signingSecret');
    });

    it('requires enabled robots to remove inactive or removed business lines before saving', async () => {
        vi.mocked(api.getBotNotificationBusinessLines).mockResolvedValueOnce([
            { id: 101, externalCode: 'ALPHA', displayName: 'Acme', operational: false },
            { id: 102, externalCode: 'BETA', displayName: 'Example Product', operational: true },
        ]);
        mockRobotApis(robotWithSelectedScope([101, 999], true));
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        fireEvent.change(await screen.findByLabelText('群备注'), { target: { value: '范围修正' } });
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        expect(await screen.findByText('启用前请移除不可用业务线：ALPHA、#999。')).toBeTruthy();
        expect(api.updateBotNotificationRobot).not.toHaveBeenCalled();

        fireEvent.click(screen.getByLabelText(/ALPHA/));
        fireEvent.click(screen.getByLabelText(/#999/));
        fireEvent.click(screen.getByLabelText(/BETA/));
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            expectedConfigVersion: '7',
            scope: { mode: 'selected', accountIds: [102] },
        }), expect.any(Object)));
    });

    it('allows disabled robots to retain inactive or removed business lines while saving', async () => {
        vi.mocked(api.getBotNotificationBusinessLines).mockResolvedValueOnce([
            { id: 101, externalCode: 'ALPHA', displayName: 'Acme', operational: false },
        ]);
        mockRobotApis(robotWithSelectedScope([101, 999], false));
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        fireEvent.change(await screen.findByLabelText('群备注'), { target: { value: '停用保留范围' } });
        fireEvent.click(screen.getByRole('button', { name: '保存机器人' }));

        await waitFor(() => expect(api.updateBotNotificationRobot).toHaveBeenCalledWith('42', expect.objectContaining({
            expectedConfigVersion: '7',
            enabled: false,
            scope: { mode: 'selected', accountIds: [101, 999] },
        }), expect.any(Object)));
    });

    it('updates global settings with its own version and does not submit robot fields', async () => {
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('tab', { name: '全局设置' }));
        fireEvent.click(screen.getByRole('switch', { name: '机器人通知总开关' }));
        fireEvent.click(screen.getByRole('button', { name: '保存全局设置' }));

        await waitFor(() => expect(api.updateBotNotificationSettings).toHaveBeenCalledWith({
            expectedConfigVersion: '9',
            enabled: false,
        }, expect.any(Object)));
        expect(api.updateBotNotificationRobot).not.toHaveBeenCalled();
    });

    it('shows global setting save failures with error tone', async () => {
        vi.mocked(api.updateBotNotificationSettings).mockRejectedValueOnce(new BotNotificationApiError(
            '保存全局设置失败，请重试。',
            500,
            'GLOBAL_SETTINGS_FAILED',
        ));
        render(<BotNotificationConfig />);
        await screen.findByText('运营通知群');

        fireEvent.click(screen.getByRole('tab', { name: '全局设置' }));
        fireEvent.click(screen.getByRole('switch', { name: '机器人通知总开关' }));
        fireEvent.click(screen.getByRole('button', { name: '保存全局设置' }));

        expect(await screen.findByText('保存全局设置失败，请重试。')).toBeTruthy();
        const notice = noticeForText('保存全局设置失败，请重试。');
        expect(notice?.classList.contains('error')).toBe(true);
        expect(notice?.classList.contains('success')).toBe(false);
    });
});
