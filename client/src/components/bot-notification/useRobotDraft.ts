import { useCallback, useMemo, useState } from 'react';

import type {
    BotNotificationRobot,
    BotNotificationRobotMutationPayload,
    BotNotificationRobotUpdatePayload,
    BotNotificationScopeMode,
    BotNotificationSettings,
    BotNotificationTemplateKind,
    BotNotificationVersion,
} from '../../api/client';
import type { NotificationRouteDraft } from './AiAnalysisSettings';

export interface RobotDraft {
    name: string;
    note: string;
    enabled: boolean;
    baseEnabled: boolean;
    scopeMode: BotNotificationScopeMode;
    accountIds: number[];
    webhookUrl: string;
    signingSecret: string;
    clearSigningSecret: boolean;
    messageTemplate: string;
    analysisEnabled: boolean;
    analysisThreshold: number;
    primary: NotificationRouteDraft;
    fallback: NotificationRouteDraft;
    analysisMessageTemplate: string;
}

interface DraftEntry {
    sourceSignature: string;
    sourceDraft: RobotDraft;
    draft: RobotDraft;
    createRequestId: string;
    testRequestIds: Record<BotNotificationTemplateKind, string>;
}

interface UseRobotDraftInput {
    robot: BotNotificationRobot | null;
    settings: BotNotificationSettings;
    newKey?: string;
    initialDraft?: Partial<RobotDraft>;
}

export interface UseRobotDraftResult {
    key: string;
    isNew: boolean;
    draft: RobotDraft;
    dirty: boolean;
    createRequestId: string;
    updateDraft: (updates: Partial<RobotDraft>) => void;
    resetDraft: () => void;
    resetFromRobot: (robot: BotNotificationRobot) => void;
    clearCredentials: () => void;
    buildCreatePayload: () => BotNotificationRobotMutationPayload;
    buildUpdatePayload: () => BotNotificationRobotUpdatePayload;
    getTestRequestId: (kind: BotNotificationTemplateKind) => string;
    renewTestRequestId: (kind: BotNotificationTemplateKind) => void;
    renewCreateRequestId: () => void;
}

function requestId(): string {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    const segment = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
    return `${segment()}${segment()}-${segment()}-4${segment().slice(1)}-a${segment().slice(1)}-${segment()}${segment()}${segment()}`;
}

function routeToDraft(route: { providerId: string | null; model: string | null }): NotificationRouteDraft {
    return {
        providerId: route.providerId || '',
        model: route.model || '',
    };
}

function routeToPayload(route: NotificationRouteDraft) {
    return {
        providerId: route.providerId || null,
        model: route.model || null,
    };
}

function versionOrDefaults(robot: BotNotificationRobot | null): BotNotificationVersion | null {
    return robot?.savedVersion || robot?.activeVersion || null;
}

function defaultDraft(settings: BotNotificationSettings): RobotDraft {
    return {
        name: '',
        note: '',
        enabled: false,
        baseEnabled: true,
        scopeMode: 'selected',
        accountIds: [],
        webhookUrl: '',
        signingSecret: '',
        clearSigningSecret: false,
        messageTemplate: settings.templates.base.defaultTemplate,
        analysisEnabled: false,
        analysisThreshold: 15,
        primary: { providerId: '', model: '' },
        fallback: { providerId: '', model: '' },
        analysisMessageTemplate: settings.templates.analysis.defaultTemplate,
    };
}

function draftFromRobot(robot: BotNotificationRobot | null, settings: BotNotificationSettings): RobotDraft {
    const version = versionOrDefaults(robot);
    if (!robot || !version) return defaultDraft(settings);
    return {
        name: robot.name,
        note: robot.note || '',
        enabled: robot.enabled,
        baseEnabled: version.baseEnabled,
        scopeMode: version.scope.mode,
        accountIds: [...version.scope.accountIds],
        webhookUrl: '',
        signingSecret: '',
        clearSigningSecret: false,
        messageTemplate: version.message.bodyTemplate,
        analysisEnabled: robot.aiEnabled,
        analysisThreshold: version.analysis.threshold,
        primary: routeToDraft(version.analysis.primary),
        fallback: routeToDraft(version.analysis.fallback),
        analysisMessageTemplate: version.analysis.messageTemplate,
    };
}

export function draftFromRobotCopy(robot: BotNotificationRobot, settings: BotNotificationSettings): RobotDraft {
    const draft = draftFromRobot(robot, settings);
    return {
        ...draft,
        name: `${robot.name} 副本`.slice(0, 60),
        enabled: false,
        webhookUrl: '',
        signingSecret: '',
        clearSigningSecret: false,
    };
}

function normalizeDraft(draft: RobotDraft): RobotDraft {
    return {
        ...draft,
        name: draft.name.trim(),
        note: draft.note.trim(),
        accountIds: draft.scopeMode === 'all' ? [] : [...new Set(draft.accountIds)].sort((left, right) => left - right),
        webhookUrl: draft.webhookUrl.trim(),
    };
}

function sameDraft(left: RobotDraft, right: RobotDraft): boolean {
    return JSON.stringify(normalizeDraft(left)) === JSON.stringify(normalizeDraft(right));
}

function toMutationPayload(draft: RobotDraft): BotNotificationRobotMutationPayload {
    const normalized = normalizeDraft(draft);
    return {
        name: normalized.name,
        note: normalized.note || null,
        enabled: normalized.enabled,
        baseEnabled: normalized.baseEnabled,
        scope: {
            mode: normalized.scopeMode,
            accountIds: normalized.scopeMode === 'selected' ? normalized.accountIds : [],
        },
        message: { bodyTemplate: draft.messageTemplate },
        analysis: {
            enabled: normalized.analysisEnabled,
            threshold: normalized.analysisThreshold,
            primary: routeToPayload(normalized.primary),
            fallback: routeToPayload(normalized.fallback),
            messageTemplate: draft.analysisMessageTemplate,
        },
        ...(normalized.webhookUrl ? { webhookUrl: normalized.webhookUrl } : {}),
        ...(draft.signingSecret ? { signingSecret: draft.signingSecret } : {}),
    };
}

function entryFor(sourceSignature: string, draft: RobotDraft): DraftEntry {
    return {
        sourceSignature,
        sourceDraft: draft,
        draft,
        createRequestId: requestId(),
        testRequestIds: {
            base: requestId(),
            analysis: requestId(),
        },
    };
}

function sourceSignature(robot: BotNotificationRobot | null, newKey: string): string {
    return robot
        ? `robot:${robot.id}:${robot.configVersion}:${robot.updatedAt}`
        : `new:${newKey}`;
}

function entryDirty(entry: DraftEntry): boolean {
    return !sameDraft(entry.draft, entry.sourceDraft);
}

function currentEntry(existing: DraftEntry | undefined, fallback: DraftEntry, signature: string): DraftEntry {
    if (!existing) return fallback;
    if (existing.sourceSignature !== signature && !entryDirty(existing)) return fallback;
    return existing;
}

export function useRobotDraft({ robot, settings, newKey = 'new', initialDraft }: UseRobotDraftInput): UseRobotDraftResult {
    const key = robot ? `robot:${robot.id}` : `new:${newKey}`;
    const signature = sourceSignature(robot, newKey);
    const sourceDraft = useMemo(() => ({
        ...draftFromRobot(robot, settings),
        ...(robot ? {} : initialDraft || {}),
    }), [initialDraft, robot, settings]);
    const [entries, setEntries] = useState<Record<string, DraftEntry>>({});
    const fallbackEntry = useMemo(() => entryFor(signature, sourceDraft), [signature, sourceDraft]);
    const storedEntry = entries[key];
    const entry = useMemo(
        () => currentEntry(storedEntry, fallbackEntry, signature),
        [fallbackEntry, signature, storedEntry],
    );
    const dirty = entryDirty(entry);

    const updateDraft = useCallback((updates: Partial<RobotDraft>) => {
        setEntries(previous => {
            const current = currentEntry(previous[key], entry, signature);
            return {
                ...previous,
                [key]: {
                    ...current,
                    draft: { ...current.draft, ...updates },
                },
            };
        });
    }, [entry, key, signature]);

    const resetDraft = useCallback(() => {
        setEntries(previous => {
            const current = currentEntry(previous[key], entry, signature);
            return { ...previous, [key]: { ...current, draft: current.sourceDraft } };
        });
    }, [entry, key, signature]);

    const resetFromRobot = useCallback((nextRobot: BotNotificationRobot) => {
        const nextDraft = draftFromRobot(nextRobot, settings);
        setEntries(previous => ({
            ...previous,
            [`robot:${nextRobot.id}`]: entryFor(sourceSignature(nextRobot, newKey), nextDraft),
        }));
    }, [newKey, settings]);

    const clearCredentials = useCallback(() => {
        updateDraft({ webhookUrl: '', signingSecret: '', clearSigningSecret: false });
    }, [updateDraft]);

    const buildCreatePayload = useCallback(() => toMutationPayload(entry.draft), [entry.draft]);

    const buildUpdatePayload = useCallback((): BotNotificationRobotUpdatePayload => {
        const expectedConfigVersion = robot?.configVersion || entry.sourceDraft.name;
        return {
            expectedConfigVersion,
            ...toMutationPayload(entry.draft),
            ...(entry.draft.clearSigningSecret && !entry.draft.signingSecret ? { clearSigningSecret: true } : {}),
        };
    }, [entry.draft, entry.sourceDraft.name, robot?.configVersion]);

    const getTestRequestId = useCallback((kind: BotNotificationTemplateKind) => entry.testRequestIds[kind], [entry.testRequestIds]);

    const renewTestRequestId = useCallback((kind: BotNotificationTemplateKind) => {
        setEntries(previous => {
            const current = currentEntry(previous[key], entry, signature);
            return {
                ...previous,
                [key]: {
                    ...current,
                    testRequestIds: { ...current.testRequestIds, [kind]: requestId() },
                },
            };
        });
    }, [entry, key, signature]);

    const renewCreateRequestId = useCallback(() => {
        setEntries(previous => {
            const current = currentEntry(previous[key], entry, signature);
            return { ...previous, [key]: { ...current, createRequestId: requestId() } };
        });
    }, [entry, key, signature]);

    return {
        key,
        isNew: !robot,
        draft: entry.draft,
        dirty,
        createRequestId: entry.createRequestId,
        updateDraft,
        resetDraft,
        resetFromRobot,
        clearCredentials,
        buildCreatePayload,
        buildUpdatePayload,
        getTestRequestId,
        renewTestRequestId,
        renewCreateRequestId,
    };
}
