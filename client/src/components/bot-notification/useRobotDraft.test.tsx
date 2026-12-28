// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { BotNotificationRobot, BotNotificationSettings } from '../../api/client';
import { draftFromRobotCopy, useRobotDraft, type UseRobotDraftResult } from './useRobotDraft';

const settings: BotNotificationSettings = {
    enabled: true,
    configVersion: '1',
    activationEpoch: '1',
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
            variables: [],
            limits: { templateCharacters: 2000, renderedCharacters: 4096 },
        },
        analysis: {
            defaultTemplate: '分析：{{analysisConclusion}}',
            variables: [],
            limits: { templateCharacters: 2000, renderedCharacters: 4096 },
        },
    },
};

function makeRobot(id: string, name: string): BotNotificationRobot {
    return {
        id,
        name,
        note: null,
        enabled: false,
        aiEnabled: false,
        configVersion: id,
        activationEpoch: '1',
        analysisEpoch: '1',
        credentialVersion: '1',
        eligibleFromWindow: '2026-09-07T12:00:00.000Z',
        analysisEligibleFromWindow: '2026-09-07T12:00:00.000Z',
        testCooldownUntil: null,
        updatedAt: '2026-09-07T10:00:00.000Z',
        deletedAt: null,
        webhook: { configured: false, masked: null },
        signingSecretConfigured: false,
        credentialState: 'missing',
        savedVersion: {
            baseEnabled: true,
            id: `${id}0`,
            configVersion: id,
            effectiveFromWindow: '2026-09-07T12:00:00.000Z',
            scope: { mode: 'selected', accountIds: [101] },
            message: { bodyTemplate: `基础-${name}-{{businessLine}}-{{count}}` },
            analysis: {
                threshold: 15,
                primary: { providerId: null, model: null },
                fallback: { providerId: null, model: null },
                messageTemplate: `分析-${name}-{{analysisConclusion}}`,
            },
        },
        activeVersion: null,
        effectiveAt: '2026-09-07T12:00:00.000Z',
        lastDelivery: null,
        lastTest: null,
    };
}

let latest: UseRobotDraftResult | null = null;

function Harness({ robot, newKey, onValue }: {
    robot: BotNotificationRobot | null;
    newKey?: string;
    onValue: (value: UseRobotDraftResult) => void;
}) {
    const value = useRobotDraft({ robot, settings, newKey });
    useEffect(() => {
        onValue(value);
    }, [onValue, value]);
    return null;
}

function capture(value: UseRobotDraftResult): void {
    latest = value;
}

afterEach(() => {
    cleanup();
    latest = null;
});

describe('useRobotDraft', () => {
    it.each([[true, false], [false, true]])('preserves full optional templates when base=%s and AI=%s', (baseEnabled, analysisEnabled) => {
        const robot = makeRobot('31', '目标群');
        const messageTemplate = '  {{businessLine}}\n{{count}}\n{{userSummary}}\n{{repeatUserBreakdown}}\n';
        const analysisMessageTemplate = '  {{analysisConclusion}}\n{{issueUserBreakdown}}\n{{issueUserDetails}}\n{{userCoverage}}\n';
        robot.savedVersion!.message.bodyTemplate = messageTemplate;
        robot.savedVersion!.analysis.messageTemplate = analysisMessageTemplate;
        robot.savedVersion!.baseEnabled = baseEnabled;
        robot.aiEnabled = analysisEnabled;
        const copy = draftFromRobotCopy(robot, settings);
        expect(copy).toMatchObject({
            messageTemplate, analysisMessageTemplate, baseEnabled, analysisEnabled,
            enabled: false, webhookUrl: '', signingSecret: '',
        });

        const view = render(<Harness robot={robot} onValue={capture} />);
        expect(latest?.dirty).toBe(false);
        const editedTemplate = `${messageTemplate}{{unknownSenderEmailCount}}`;
        act(() => latest?.updateDraft({ messageTemplate: editedTemplate }));
        const updatedRobot = { ...robot, configVersion: '32', updatedAt: '2026-09-07T11:00:00.000Z' };
        view.rerender(<Harness robot={updatedRobot} onValue={capture} />);
        expect(latest?.draft.messageTemplate).toBe(editedTemplate);
        expect(latest?.draft.analysisMessageTemplate).toBe(analysisMessageTemplate);
        for (const payload of [latest?.buildCreatePayload(), latest?.buildUpdatePayload()]) {
            expect(payload).toMatchObject({
                baseEnabled,
                message: { bodyTemplate: editedTemplate },
                analysis: { enabled: analysisEnabled, messageTemplate: analysisMessageTemplate },
            });
            expect(payload).not.toHaveProperty('userStatsEnabled');
            expect(payload?.analysis).not.toHaveProperty('userStatsEnabled');
        }
        act(() => latest?.resetDraft());
        expect(latest?.draft.messageTemplate).toBe(messageTemplate);
        expect(latest?.draft.analysisMessageTemplate).toBe(analysisMessageTemplate);
    });

    it('defaults base notifications on and sends independent only-AI create and update payloads', () => {
        const view = render(<Harness robot={null} onValue={capture} />);
        expect(latest?.draft.baseEnabled).toBe(true);
        act(() => latest?.updateDraft({ enabled: true, baseEnabled: false, analysisEnabled: true }));
        expect(latest?.buildCreatePayload()).toMatchObject({
            enabled: true, baseEnabled: false, analysis: { enabled: true },
        });
        view.rerender(<Harness robot={makeRobot('31', '目标群')} onValue={capture} />);
        act(() => latest?.updateDraft({ enabled: true, baseEnabled: false, analysisEnabled: true }));
        expect(latest?.dirty).toBe(true);
        expect(latest?.buildUpdatePayload()).toMatchObject({
            expectedConfigVersion: '31', enabled: true, baseEnabled: false, analysis: { enabled: true },
        });
        act(() => latest?.resetDraft());
        expect(latest?.draft.baseEnabled).toBe(true);
    });

    it.each([true, false])('copies baseEnabled=%s from the saved version without enabling the robot', baseEnabled => {
        const robot = makeRobot('31', '目标群');
        robot.savedVersion!.baseEnabled = baseEnabled;
        robot.aiEnabled = true;
        expect(draftFromRobotCopy(robot, settings)).toMatchObject({
            enabled: false, baseEnabled, analysisEnabled: true, webhookUrl: '', signingSecret: '',
        });
    });

    it('keeps local drafts isolated by robotId when switching between robots', () => {
        const robotA = makeRobot('11', 'A群');
        const robotB = makeRobot('22', 'B群');
        const view = render(<Harness robot={robotA} onValue={capture} />);

        act(() => latest?.updateDraft({ note: 'A群草稿' }));
        expect(latest?.draft.note).toBe('A群草稿');

        view.rerender(<Harness robot={robotB} onValue={capture} />);
        expect(latest?.draft.name).toBe('B群');
        expect(latest?.draft.note).toBe('');
        act(() => latest?.updateDraft({ note: 'B群草稿' }));

        view.rerender(<Harness robot={robotA} onValue={capture} />);
        expect(latest?.draft.name).toBe('A群');
        expect(latest?.draft.note).toBe('A群草稿');
    });

    it('keeps create and test request IDs stable across retries until explicitly renewed', () => {
        render(<Harness robot={null} newKey="new-robot" onValue={capture} />);

        const createRequestId = latest?.createRequestId;
        const baseTestRequestId = latest?.getTestRequestId('base');
        act(() => latest?.updateDraft({ name: '新机器人' }));

        expect(latest?.createRequestId).toBe(createRequestId);
        expect(latest?.getTestRequestId('base')).toBe(baseTestRequestId);
        act(() => latest?.renewTestRequestId('base'));
        expect(latest?.getTestRequestId('base')).not.toBe(baseTestRequestId);
    });

    it('builds update payloads with expectedConfigVersion and omits blank credential replacements', () => {
        render(<Harness robot={makeRobot('31', '目标群')} onValue={capture} />);
        act(() => latest?.updateDraft({ enabled: true, signingSecret: '', webhookUrl: '' }));

        const payload = latest?.buildUpdatePayload();
        expect(payload).toMatchObject({
            expectedConfigVersion: '31',
            name: '目标群',
            enabled: true,
            scope: { mode: 'selected', accountIds: [101] },
        });
        expect(payload).not.toHaveProperty('webhookUrl');
        expect(payload).not.toHaveProperty('signingSecret');
    });
});
