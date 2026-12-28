// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { BotNotificationDelivery } from '../../api/client';
import DeliveryLog from './DeliveryLog';

const deliveries: BotNotificationDelivery[] = [
    {
        id: '501',
        batchId: '301',
        robotId: '42',
        robotName: '运营通知群',
        groupNote: '晚班值守',
        accountId: 101,
        businessLine: 'ALPHA',
        windowStartedAt: '2026-09-07T09:00:00.000Z',
        windowClosedAt: '2026-09-07T10:00:00.000Z',
        messageType: 'base',
        status: 'failed',
        attempts: 2,
        maxAttempts: 5,
        nextRunAt: '2026-09-07T10:10:00.000Z',
        createdAt: '2026-09-07T10:00:03.000Z',
        updatedAt: '2026-09-07T10:03:00.000Z',
        sentAt: null,
        lastHttpStatus: 401,
        lastProviderCode: 601,
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_REJECTED',
        lastProviderInfo: 'signature rejected',
        analysis: null,
    },
    {
        id: '502',
        batchId: '301',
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
        createdAt: '2026-09-07T10:01:03.000Z',
        updatedAt: '2026-09-07T10:05:00.000Z',
        sentAt: null,
        lastHttpStatus: 504,
        lastProviderCode: null,
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_TIMEOUT',
        lastProviderInfo: 'timeout',
        analysis: {
            id: '900',
            status: 'analyzing',
            progressPhase: 'map',
            nextWorkIndex: 9,
            sourceEmailCount: 17,
            analyzedEmailCount: 8,
            modelUsed: 'model-a',
            providerUsed: 'provider-a',
            progressUpdatedAt: '2026-09-07T10:04:00.000Z',
            lastErrorCode: null,
        },
    },
];

afterEach(cleanup);

describe('DeliveryLog', () => {
    it('explains a cancelled analysis notification without claiming the model never ran', () => {
        render(<DeliveryLog deliveries={[{
            ...deliveries[1], status: 'cancelled', attempts: 0,
            lastHttpStatus: null, lastErrorCode: 'BOT_NOTIFICATION_ANALYSIS_NOT_AVAILABLE',
            analysis: { ...deliveries[1].analysis!, status: 'failed', providerUsed: null, modelUsed: null,
                lastErrorCode: 'BOT_ANALYSIS_PROVIDER_EMPTY_RESPONSE' },
        }]} loading={false} error={null} onRefresh={() => undefined} />);
        expect(screen.getByText('分析失败 · AI 返回空内容')).toBeTruthy();
        expect(screen.getByText('分析未成功，未发送预警')).toBeTruthy();
        expect(screen.getByText('发送尝试 0/5')).toBeTruthy();
        expect(screen.getByText('未记录模型信息')).toBeTruthy();
        expect(screen.queryByText('无实际模型')).toBeNull();
    });

    it('separates delivery errors, unknown receipts and AI progress evidence', () => {
        render(<DeliveryLog deliveries={deliveries} loading={false} error={null} onRefresh={() => undefined} />);

        expect(screen.getByText('基础通知')).toBeTruthy();
        expect(screen.getByText('投递失败')).toBeTruthy();
        expect(screen.getByText('平台拒绝请求')).toBeTruthy();
        expect(screen.getByText('下次：09/07 18:10')).toBeTruthy();
        expect(screen.getByText('高峰分析')).toBeTruthy();
        expect(screen.getByText('回执不确定')).toBeTruthy();
        expect(screen.getByText('分析中 · 逐封分类 · 8/17')).toBeTruthy();
        expect(screen.getByText('provider-a / model-a')).toBeTruthy();
    });

    it('shows unknown progress when the backend cannot classify analysis state', () => {
        render(<DeliveryLog
            deliveries={[{ ...deliveries[1], analysis: { ...deliveries[1].analysis!, status: 'mystery', progressPhase: null } }]}
            loading={false}
            error={null}
            onRefresh={() => undefined}
        />);

        expect(screen.getByText('分析状态未知')).toBeTruthy();
        expect(screen.getByText('回执不确定')).toBeTruthy();
    });

    it.each([
        ['queued', 'BOT_NOTIFICATION_ANALYSIS_WAITING_FOR_BASE', '等待基础通知'],
        ['queued', null, '等待分析'],
        ['retrying_analysis', 'BOT_ANALYSIS_SCHEMA_INVALID', '等待分析重试 · 逐封分类 · 8/17'],
    ])('does not describe %s as active model work', (status, lastErrorCode, expected) => {
        render(<DeliveryLog deliveries={[{ ...deliveries[1], analysis: { ...deliveries[1].analysis!, status, lastErrorCode } }]}
            loading={false} error={null} onRefresh={() => undefined} />);
        expect(screen.getByText(expected!)).toBeTruthy();
        expect(screen.queryByText(/^分析中/)).toBeNull();
    });
});
