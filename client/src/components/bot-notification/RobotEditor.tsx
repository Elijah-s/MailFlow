import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, AlertCircle, CheckCircle2, ChevronDown, Loader, Save, Send } from 'lucide-react';

import {
    api,
    BotNotificationApiError,
    type BotNotificationAiProvider,
    type BotNotificationBusinessLine,
    type BotNotificationDelivery,
    type BotNotificationRobot,
    type BotNotificationSettings,
    type BotNotificationTemplateKind,
    type BotNotificationTestRecord,
} from '../../api/client';
import AiAnalysisSettings, { type NotificationRouteDraft } from './AiAnalysisSettings';
import BusinessLineSelector from './BusinessLineSelector';
import DeliveryLog from './DeliveryLog';
import { hasActiveDelivery } from './deliveryState';
import NotificationCredentials from './NotificationCredentials';
import NotificationPreview, { type NotificationPreviewState } from './NotificationPreview';
import NotificationTemplateEditor from './NotificationTemplateEditor';
import RobotVersionNotice from './RobotVersionNotice';
import { getTemplateError } from './templateRequirements';
import { useRobotDraft, type RobotDraft } from './useRobotDraft';

const PREVIEW_DEBOUNCE_MS = 350;
const TEST_RECOVERY_RETRY_MS = 1000;
const TEST_RECOVERY_MAX_ATTEMPTS = 4;

type FeedbackTone = 'success' | 'error' | 'warning' | 'pending';

interface FeedbackNotice {
    tone: FeedbackTone;
    message: string;
}

interface RecoveringTest {
    kind: BotNotificationTemplateKind;
    requestId: string;
}

interface ConflictDiffRow {
    label: string;
    draft: string;
    latest: string;
    multiline?: boolean;
}

interface RobotEditorProps {
    robot: BotNotificationRobot | null;
    settings: BotNotificationSettings;
    businessLines: BotNotificationBusinessLine[];
    providers: BotNotificationAiProvider[];
    modelsLoading: boolean;
    modelsError: string | null;
    newKey?: string;
    initialDraft?: Partial<RobotDraft>;
    onBack: () => void;
    onSaved: (robot: BotNotificationRobot) => void;
    onCreated: (robot: BotNotificationRobot) => void;
    onDirtyChange: (dirty: boolean) => void;
}

interface PreviewHookState extends NotificationPreviewState {
    validatedTemplate: string | null;
}

function formatDateTime(value: string | null): string {
    if (!value) return '暂无';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '暂无';
    return date.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).replace(',', '');
}

function errorMessage(error: unknown, fallback: string): string {
    return error instanceof BotNotificationApiError ? error.message : fallback;
}

function routeIsActive(route: NotificationRouteDraft, providers: BotNotificationAiProvider[]): boolean {
    if (!route.providerId || !route.model || route.providerId.length > 100 || route.model.length > 100) return false;
    const provider = providers.find(candidate => candidate.id === route.providerId);
    return Boolean(provider?.models.includes(route.model));
}

function routeMatches(left: NotificationRouteDraft, right: NotificationRouteDraft): boolean {
    return left.providerId === right.providerId && left.model === right.model;
}

function getPrimaryRouteError(route: NotificationRouteDraft, providers: BotNotificationAiProvider[]): string | null {
    if (!route.providerId || !route.model) return '请选择主服务商和模型。';
    if (!routeIsActive(route, providers)) return '已保存的主模型当前不可用，请重新选择。';
    return null;
}

function getFallbackRouteError(
    route: NotificationRouteDraft,
    primary: NotificationRouteDraft,
    providers: BotNotificationAiProvider[],
): string | null {
    if (!route.providerId && !route.model) return null;
    if (!route.providerId || !route.model) return '备用服务商和模型必须成对选择。';
    if (!routeIsActive(route, providers)) return '已保存的备用模型当前不可用，请重新选择或设为无备用。';
    if (routeMatches(route, primary)) return '备用模型不能与主模型相同。';
    return null;
}

function unavailableBusinessLineLabels(accountIds: number[], businessLines: BotNotificationBusinessLine[]): string[] {
    const byId = new Map(businessLines.map(line => [line.id, line]));
    return accountIds.flatMap(accountId => {
        const line = byId.get(accountId);
        if (line?.operational) return [];
        return [line?.externalCode || `#${accountId}`];
    });
}

function textOrEmpty(value: string | null | undefined): string {
    const text = String(value || '').trim();
    return text || '未填写';
}

function enabledLabel(enabled: boolean): string {
    return enabled ? '启用' : '停用';
}

function credentialSummary(robot: BotNotificationRobot): string {
    const labels: Record<BotNotificationRobot['credentialState'], string> = {
        configured: '已配置',
        invalid: '异常',
        missing: '未配置',
    };
    return `${labels[robot.credentialState]} · v${robot.credentialVersion}`;
}

function scopeSummary(mode: 'all' | 'selected', accountIds: number[], businessLines: BotNotificationBusinessLine[]): string {
    if (mode === 'all') return '全部业务线';
    if (accountIds.length === 0) return '未选择业务线';
    return accountIds.map(accountId => businessLines.find(line => line.id === accountId)?.externalCode || `#${accountId}`).join('、');
}

function robotScopeSummary(robot: BotNotificationRobot, businessLines: BotNotificationBusinessLine[]): string {
    const version = robot.savedVersion || robot.activeVersion;
    if (!version) return '暂无已保存范围';
    return scopeSummary(version.scope.mode, version.scope.accountIds, businessLines);
}

function routeSummary(route: NotificationRouteDraft | { providerId: string | null; model: string | null }): string {
    if (!route.providerId || !route.model) return '未配置';
    return `${route.providerId} / ${route.model}`;
}

function templateFromRobot(robot: BotNotificationRobot, kind: BotNotificationTemplateKind): string {
    const version = robot.savedVersion || robot.activeVersion;
    if (!version) return '暂无';
    return kind === 'base' ? version.message.bodyTemplate : version.analysis.messageTemplate;
}

function conflictDiffRows(
    draft: RobotDraft,
    baseRobot: BotNotificationRobot,
    latestRobot: BotNotificationRobot,
    businessLines: BotNotificationBusinessLine[],
): ConflictDiffRow[] {
    const latestVersion = latestRobot.savedVersion || latestRobot.activeVersion;
    return [
        { label: '名称', draft: textOrEmpty(draft.name), latest: textOrEmpty(latestRobot.name) },
        { label: '群备注', draft: textOrEmpty(draft.note), latest: textOrEmpty(latestRobot.note) },
        { label: '启停', draft: enabledLabel(draft.enabled), latest: enabledLabel(latestRobot.enabled) },
        { label: '接收范围', draft: scopeSummary(draft.scopeMode, draft.accountIds, businessLines), latest: robotScopeSummary(latestRobot, businessLines) },
        { label: '基础模板', draft: draft.messageTemplate, latest: templateFromRobot(latestRobot, 'base'), multiline: true },
        { label: '基础通知', draft: enabledLabel(draft.baseEnabled), latest: latestVersion ? enabledLabel(latestVersion.baseEnabled) : '暂无' },
        { label: 'AI 分析', draft: enabledLabel(draft.analysisEnabled), latest: enabledLabel(latestRobot.aiEnabled) },
        { label: '分析阈值', draft: String(draft.analysisThreshold), latest: latestVersion ? String(latestVersion.analysis.threshold) : '暂无' },
        { label: '主模型', draft: routeSummary(draft.primary), latest: latestVersion ? routeSummary(latestVersion.analysis.primary) : '暂无' },
        { label: '备用模型', draft: routeSummary(draft.fallback), latest: latestVersion ? routeSummary(latestVersion.analysis.fallback) : '暂无' },
        { label: '分析模板', draft: draft.analysisMessageTemplate, latest: templateFromRobot(latestRobot, 'analysis'), multiline: true },
        { label: '凭据状态', draft: credentialSummary(baseRobot), latest: credentialSummary(latestRobot) },
    ];
}

function testStatusMessage(result: BotNotificationTestRecord | null): string | null {
    if (!result) return null;
    if (result.status === 'success') return '测试发送成功';
    if (result.status === 'failed') return '测试发送失败';
    if (result.status === 'unknown') return '测试回执不确定';
    return '测试处理中';
}

function testFeedback(result: BotNotificationTestRecord): FeedbackNotice {
    if (result.status === 'success') return { tone: 'success', message: '测试发送成功' };
    if (result.status === 'failed') return { tone: 'error', message: '测试发送失败' };
    if (result.status === 'unknown') return { tone: 'warning', message: '测试回执不确定' };
    return { tone: 'pending', message: '测试处理中' };
}

function isNetworkUncertain(error: unknown): boolean {
    return !(error instanceof BotNotificationApiError);
}

function remainingMilliseconds(value: string | null, now: number): number {
    if (!value) return 0;
    const expiresAt = new Date(value).getTime();
    if (!Number.isFinite(expiresAt)) return 0;
    return Math.max(0, expiresAt - now);
}

function formatCooldown(milliseconds: number): string {
    const seconds = Math.max(1, Math.ceil(milliseconds / 1000));
    return `测试冷却中，约 ${seconds} 秒后可重试。`;
}

function useCooldownNow(cooldownUntil: string | null): number {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        if (remainingMilliseconds(cooldownUntil, Date.now()) <= 0) return undefined;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [cooldownUntil]);

    return now;
}

function FeedbackIcon({ tone }: { tone: FeedbackTone }) {
    if (tone === 'success') return <CheckCircle2 size={15} aria-hidden="true" />;
    if (tone === 'pending') return <Loader size={15} className="bot-notification-spin" aria-hidden="true" />;
    return <AlertCircle size={15} aria-hidden="true" />;
}

function useServerPreview(kind: BotNotificationTemplateKind, template: string): PreviewHookState {
    const requestSequence = useRef(0);
    const [state, setState] = useState<PreviewHookState>({
        text: '',
        characterCount: null,
        pending: false,
        error: null,
        validatedTemplate: null,
    });

    useEffect(() => {
        const sequence = ++requestSequence.current;
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            setState(previous => ({ ...previous, pending: true, error: null }));
            void api.previewBotNotification(kind, template, { signal: controller.signal })
                .then(result => {
                    if (requestSequence.current !== sequence) return;
                    setState({
                        text: result.text,
                        characterCount: result.characterCount,
                        pending: false,
                        error: null,
                        validatedTemplate: template,
                    });
                })
                .catch((previewError: unknown) => {
                    if (controller.signal.aborted || requestSequence.current !== sequence) return;
                    setState(previous => ({
                        ...previous,
                        pending: false,
                        error: errorMessage(previewError, '模板预览校验失败'),
                        validatedTemplate: template,
                    }));
                });
        }, PREVIEW_DEBOUNCE_MS);
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [kind, template]);

    return state;
}

export default function RobotEditor({
    robot,
    settings,
    businessLines,
    providers,
    modelsLoading,
    modelsError,
    newKey,
    initialDraft,
    onBack,
    onSaved,
    onCreated,
    onDirtyChange,
}: RobotEditorProps) {
    const [adoptedRobot, setAdoptedRobot] = useState<BotNotificationRobot | null>(null);
    const currentRobot = adoptedRobot && robot && adoptedRobot.id === robot.id ? adoptedRobot : robot;
    const draftState = useRobotDraft({ robot: currentRobot, settings, newKey, initialDraft });
    const { draft, dirty, isNew } = draftState;
    const [saving, setSaving] = useState(false);
    const [testingKind, setTestingKind] = useState<BotNotificationTemplateKind | null>(null);
    const [testMenuOpen, setTestMenuOpen] = useState(false);
    const [aiExpanded, setAiExpanded] = useState(draft.analysisEnabled);
    const [activePreviewKind, setActivePreviewKind] = useState<BotNotificationTemplateKind>('base');
    const [error, setError] = useState('');
    const [feedback, setFeedback] = useState<FeedbackNotice | null>(null);
    const [conflict, setConflict] = useState(false);
    const [conflictLatest, setConflictLatest] = useState<BotNotificationRobot | null>(null);
    const [conflictLatestLoading, setConflictLatestLoading] = useState(false);
    const [conflictLatestError, setConflictLatestError] = useState<string | null>(null);
    const [saveAttempted, setSaveAttempted] = useState(false);
    const [lastTest, setLastTest] = useState<BotNotificationTestRecord | null>(currentRobot?.lastTest || null);
    const [recoveringTest, setRecoveringTest] = useState<RecoveringTest | null>(null);
    const [deliveries, setDeliveries] = useState<BotNotificationDelivery[]>(currentRobot?.lastDelivery ? [currentRobot.lastDelivery] : []);
    const [deliveriesLoading, setDeliveriesLoading] = useState(false);
    const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
    const saveControllerRef = useRef<AbortController | null>(null);
    const testControllerRef = useRef<AbortController | null>(null);
    const testRecoveryControllerRef = useRef<AbortController | null>(null);
    const deliveryControllerRef = useRef<AbortController | null>(null);
    const conflictLatestControllerRef = useRef<AbortController | null>(null);
    const cooldownNow = useCooldownNow(currentRobot?.testCooldownUntil || null);

    useEffect(() => {
        setAdoptedRobot(null);
        setConflictLatest(null);
        setConflictLatestError(null);
    }, [robot?.id]);

    useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

    useEffect(() => {
        setAiExpanded(draft.analysisEnabled);
    }, [draft.analysisEnabled, draftState.key]);

    const loadDeliveries = useCallback((silent = false): void => {
        if (!currentRobot) return;
        deliveryControllerRef.current?.abort();
        const controller = new AbortController();
        deliveryControllerRef.current = controller;
        if (!silent) setDeliveriesLoading(true);
        setDeliveriesError(null);
        void api.getBotNotificationDeliveries({ robotId: currentRobot.id, limit: 20 }, { signal: controller.signal })
            .then(result => {
                if (controller.signal.aborted) return;
                setDeliveries(result.items);
            })
            .catch((deliveryError: unknown) => {
                if (controller.signal.aborted) return;
                setDeliveriesError(errorMessage(deliveryError, '获取投递记录失败'));
            })
            .finally(() => {
                if (!controller.signal.aborted) setDeliveriesLoading(false);
            });
    }, [currentRobot]);

    useEffect(() => {
        setDeliveries(currentRobot?.lastDelivery ? [currentRobot.lastDelivery] : []);
        setLastTest(currentRobot?.lastTest || null);
        if (currentRobot) loadDeliveries(true);
        return () => deliveryControllerRef.current?.abort();
    }, [currentRobot, loadDeliveries]);

    useEffect(() => {
        if (!currentRobot || !hasActiveDelivery(deliveries)) return undefined;
        let timer: number | null = null;
        const schedule = () => {
            if (document.visibilityState === 'hidden') return;
            timer = window.setTimeout(() => {
                loadDeliveries(true);
                schedule();
            }, 5000);
        };
        const handleVisibility = () => {
            if (timer !== null) window.clearTimeout(timer);
            timer = null;
            schedule();
        };
        schedule();
        document.addEventListener('visibilitychange', handleVisibility);
        return () => {
            if (timer !== null) window.clearTimeout(timer);
            document.removeEventListener('visibilitychange', handleVisibility);
        };
    }, [currentRobot, deliveries, loadDeliveries]);

    useEffect(() => () => {
        saveControllerRef.current?.abort();
        testControllerRef.current?.abort();
        testRecoveryControllerRef.current?.abort();
        deliveryControllerRef.current?.abort();
        conflictLatestControllerRef.current?.abort();
    }, []);

    const basePreview = useServerPreview('base', draft.messageTemplate);
    const analysisPreview = useServerPreview('analysis', draft.analysisMessageTemplate);
    const nameValidationError = !draft.name.trim() ? '机器人名称不能为空。' : null;
    const unavailableScopeLabels = draft.scopeMode === 'selected'
        ? unavailableBusinessLineLabels(draft.accountIds, businessLines)
        : [];
    const scopeValidationError = draft.enabled && draft.scopeMode === 'selected'
        ? draft.accountIds.length === 0
            ? '启用前至少选择一个业务线。'
            : unavailableScopeLabels.length > 0
                ? `启用前请移除不可用业务线：${unavailableScopeLabels.join('、')}。`
                : null
        : null;
    const credentialsInvalid = currentRobot?.credentialState === 'invalid';
    const webhookValidationError = draft.enabled && (credentialsInvalid || !currentRobot?.webhook.configured) && !draft.webhookUrl.trim()
        ? credentialsInvalid ? '凭据异常，启用前需要重新填写 Webhook 地址。' : '启用前需要先保存 Webhook 地址。'
        : null;
    const signingSecretValidationError = draft.enabled && credentialsInvalid && currentRobot?.signingSecretConfigured && !draft.clearSigningSecret && !draft.signingSecret.trim()
        ? '凭据异常，启用前需要重新填写签名密钥。'
        : null;
    const nameError = saveAttempted ? nameValidationError : null;
    const scopeError = saveAttempted ? scopeValidationError : null;
    const webhookError = saveAttempted ? webhookValidationError : null;
    const signingSecretError = saveAttempted ? signingSecretValidationError : null;
    const baseTemplateError = getTemplateError(draft.messageTemplate, settings.templates.base.variables, settings.templates.base.limits.templateCharacters)
        || (basePreview.validatedTemplate === draft.messageTemplate ? basePreview.error : null);
    const analysisTemplateError = getTemplateError(draft.analysisMessageTemplate, settings.templates.analysis.variables, settings.templates.analysis.limits.templateCharacters)
        || (analysisPreview.validatedTemplate === draft.analysisMessageTemplate ? analysisPreview.error : null);
    const thresholdError = !Number.isInteger(draft.analysisThreshold) || draft.analysisThreshold < 1 || draft.analysisThreshold > 10000;
    const primaryError = getPrimaryRouteError(draft.primary, providers);
    const fallbackError = getFallbackRouteError(draft.fallback, draft.primary, providers);
    const routeValidationActive = draft.analysisEnabled;
    const previewsCurrent = basePreview.validatedTemplate === draft.messageTemplate
        && analysisPreview.validatedTemplate === draft.analysisMessageTemplate
        && !basePreview.pending
        && !analysisPreview.pending;
    const cooldownRemaining = remainingMilliseconds(currentRobot?.testCooldownUntil || null, cooldownNow);
    const cooldownMessage = cooldownRemaining > 0 ? formatCooldown(cooldownRemaining) : null;
    const hasTestCredentials = Boolean(currentRobot
        && currentRobot.credentialState === 'configured'
        && currentRobot.webhook.configured);
    const canSave = (isNew || dirty)
        && !saving
        && !testingKind
        && !nameError
        && !baseTemplateError
        && !analysisTemplateError
        && !thresholdError
        && !scopeError
        && !webhookError
        && !signingSecretError
        && (!routeValidationActive || (!primaryError && !fallbackError));
    const canTest = Boolean(currentRobot && !dirty && !saving && !testingKind && !recoveringTest && !isNew && settings.enabled && currentRobot.deletedAt === null && hasTestCredentials && !cooldownMessage);

    const updateDraft = useCallback((updates: Partial<RobotDraft>): void => {
        draftState.updateDraft(updates);
        setFeedback(null);
        setError('');
        setConflict(false);
        setConflictLatest(null);
        setConflictLatestError(null);
    }, [draftState]);

    useEffect(() => {
        if (!currentRobot || !recoveringTest) return undefined;
        const robotId = currentRobot.id;
        const { kind, requestId } = recoveringTest;
        testRecoveryControllerRef.current?.abort();
        const controller = new AbortController();
        testRecoveryControllerRef.current = controller;
        let attemptCount = 0;
        let timer: number | null = null;

        const schedule = () => {
            timer = window.setTimeout(poll, TEST_RECOVERY_RETRY_MS);
        };
        const finish = (result: BotNotificationTestRecord) => {
            setLastTest(result);
            setFeedback(testFeedback(result));
            if (result.status === 'pending') {
                schedule();
                return;
            }
            draftState.renewTestRequestId(kind);
            setRecoveringTest(null);
        };
        const fail = () => {
            attemptCount += 1;
            if (attemptCount < TEST_RECOVERY_MAX_ATTEMPTS) {
                schedule();
                return;
            }
            setFeedback({ tone: 'warning', message: '测试状态仍不确定，请稍后刷新结果。' });
            setRecoveringTest(null);
        };
        function poll(): void {
            void api.getBotNotificationRobotTest(robotId, requestId, { signal: controller.signal })
                .then(result => {
                    if (!controller.signal.aborted) finish(result);
                })
                .catch(() => {
                    if (!controller.signal.aborted) fail();
                });
        }

        poll();
        return () => {
            controller.abort();
            if (timer !== null) window.clearTimeout(timer);
        };
    }, [currentRobot, draftState, recoveringTest]);

    const handleSave = useCallback(async (): Promise<void> => {
        setSaveAttempted(true);
        setFeedback(null);
        setError('');
        setConflict(false);
        setConflictLatest(null);
        setConflictLatestError(null);
        if (nameValidationError || baseTemplateError || analysisTemplateError || thresholdError
            || (routeValidationActive && (primaryError || fallbackError))
            || scopeValidationError
            || webhookValidationError
            || signingSecretValidationError) {
            setError('请先修正页面中的配置问题。');
            return;
        }
        saveControllerRef.current?.abort();
        const controller = new AbortController();
        saveControllerRef.current = controller;
        setSaving(true);
        try {
            if (isNew) {
                const created = await api.createBotNotificationRobot(
                    draftState.buildCreatePayload(),
                    draftState.createRequestId,
                    { signal: controller.signal },
                );
                setFeedback({ tone: 'success', message: '机器人已创建。' });
                onCreated(created);
            } else if (currentRobot) {
                const saved = await api.updateBotNotificationRobot(currentRobot.id, draftState.buildUpdatePayload(), { signal: controller.signal });
                setAdoptedRobot(null);
                draftState.resetFromRobot(saved);
                setFeedback({ tone: 'success', message: '机器人已保存。' });
                onSaved(saved);
            }
        } catch (saveError) {
            if (controller.signal.aborted) return;
            const isConflict = saveError instanceof BotNotificationApiError && saveError.code === 'ROBOT_CONFIG_CONFLICT';
            setConflict(isConflict);
            setError(errorMessage(saveError, isNew ? '创建机器人失败' : '保存机器人失败'));
        } finally {
            if (!controller.signal.aborted) setSaving(false);
        }
    }, [
        analysisTemplateError,
        baseTemplateError,
        draftState,
        fallbackError,
        isNew,
        nameValidationError,
        onCreated,
        onSaved,
        primaryError,
        currentRobot,
        routeValidationActive,
        scopeValidationError,
        signingSecretValidationError,
        thresholdError,
        webhookValidationError,
    ]);

    const handleViewConflictLatest = useCallback(async (): Promise<void> => {
        if (!currentRobot) return;
        conflictLatestControllerRef.current?.abort();
        const controller = new AbortController();
        conflictLatestControllerRef.current = controller;
        setConflictLatestLoading(true);
        setConflictLatestError(null);
        try {
            const latest = await api.getBotNotificationRobot(currentRobot.id, { signal: controller.signal });
            if (controller.signal.aborted) return;
            setConflictLatest(latest);
        } catch (latestError) {
            if (!controller.signal.aborted) setConflictLatestError(errorMessage(latestError, '获取当前版本失败'));
        } finally {
            if (!controller.signal.aborted) setConflictLatestLoading(false);
        }
    }, [currentRobot]);

    const handleLoadConflictLatest = useCallback((): void => {
        if (!conflictLatest) return;
        if (!window.confirm('载入当前版本会丢弃未保存草稿，是否继续？')) return;
        draftState.resetFromRobot(conflictLatest);
        setAdoptedRobot(conflictLatest);
        setConflict(false);
        setConflictLatest(null);
        setConflictLatestError(null);
        setError('');
        setFeedback({ tone: 'warning', message: '已载入当前版本，原草稿已丢弃。' });
    }, [conflictLatest, draftState]);

    const handleOverrideConflictLatest = useCallback(async (): Promise<void> => {
        if (!currentRobot || !conflictLatest) return;
        if (!window.confirm('将用当前草稿覆盖已查看的当前版本，是否继续？')) return;
        setSaveAttempted(true);
        setFeedback(null);
        setError('');
        if (nameValidationError || baseTemplateError || analysisTemplateError || thresholdError
            || (routeValidationActive && (primaryError || fallbackError))
            || scopeValidationError
            || webhookValidationError
            || signingSecretValidationError) {
            setError('请先修正页面中的配置问题。');
            return;
        }
        saveControllerRef.current?.abort();
        const controller = new AbortController();
        saveControllerRef.current = controller;
        setSaving(true);
        try {
            const payload = {
                ...draftState.buildUpdatePayload(),
                expectedConfigVersion: conflictLatest.configVersion,
            };
            const saved = await api.updateBotNotificationRobot(currentRobot.id, payload, { signal: controller.signal });
            setAdoptedRobot(null);
            draftState.resetFromRobot(saved);
            setConflict(false);
            setConflictLatest(null);
            setConflictLatestError(null);
            setFeedback({ tone: 'success', message: '机器人已保存。' });
            onSaved(saved);
        } catch (overrideError) {
            if (controller.signal.aborted) return;
            const isConflict = overrideError instanceof BotNotificationApiError && overrideError.code === 'ROBOT_CONFIG_CONFLICT';
            setConflict(isConflict);
            if (isConflict) setConflictLatest(null);
            setError(errorMessage(overrideError, '保存机器人失败'));
        } finally {
            if (!controller.signal.aborted) setSaving(false);
        }
    }, [
        analysisTemplateError,
        baseTemplateError,
        conflictLatest,
        currentRobot,
        draftState,
        fallbackError,
        nameValidationError,
        onSaved,
        primaryError,
        routeValidationActive,
        scopeValidationError,
        signingSecretValidationError,
        thresholdError,
        webhookValidationError,
    ]);

    const handleTest = useCallback(async (kind: BotNotificationTemplateKind): Promise<void> => {
        if (!currentRobot || !canTest) return;
        setTestMenuOpen(false);
        const label = kind === 'base' ? '基础通知' : '高峰分析';
        const confirmText = [
            `将向机器人「${currentRobot.name}」发送${label}测试。`,
            currentRobot.note ? `群备注：${currentRobot.note}` : '群备注：无',
            `已保存版本 v${currentRobot.configVersion}`,
            '测试使用固定样例，不读取邮件、不调用 AI。',
        ].join('\n');
        if (!window.confirm(confirmText)) return;
        testControllerRef.current?.abort();
        const controller = new AbortController();
        testControllerRef.current = controller;
        const requestId = draftState.getTestRequestId(kind);
        setTestingKind(kind);
        setFeedback(null);
        setError('');
        try {
            const result = await api.testBotNotificationRobot(currentRobot.id, {
                expectedConfigVersion: currentRobot.configVersion,
                messageType: kind,
                requestId,
            }, { signal: controller.signal });
            setLastTest(result);
            setFeedback(testFeedback(result));
            if (result.status === 'pending') setRecoveringTest({ kind, requestId });
            else draftState.renewTestRequestId(kind);
        } catch (testError) {
            if (controller.signal.aborted) return;
            if (isNetworkUncertain(testError)) {
                setFeedback({ tone: 'pending', message: '测试状态未确认，正在刷新结果，不会重复发送。' });
                setRecoveringTest({ kind, requestId });
                return;
            }
            setError(errorMessage(testError, '发送测试消息失败'));
        } finally {
            if (!controller.signal.aborted) setTestingKind(null);
        }
    }, [canTest, currentRobot, draftState]);

    const conflictRows = currentRobot && conflictLatest
        ? conflictDiffRows(draft, currentRobot, conflictLatest, businessLines)
        : [];

    return (
        <section className="bot-notification-editor" aria-labelledby="bot-notification-editor-title">
            <div className="bot-notification-editor-header">
                <button type="button" className="bot-notification-secondary" onClick={onBack}>
                    <ArrowLeft size={15} />返回列表
                </button>
                <div>
                    <h2 id="bot-notification-editor-title">{isNew ? '新增机器人' : draft.name || currentRobot?.name}</h2>
                    <p>{isNew ? '未保存 · 当前停用' : `ID ${currentRobot?.id} · 版本 v${currentRobot?.configVersion}`}</p>
                </div>
            </div>

            <RobotVersionNotice robot={currentRobot} isNew={isNew} />

            <div className="bot-notification-editor-grid">
                <div className="bot-notification-editor-main">
                    <section className="bot-notification-section" aria-labelledby="bot-notification-basic-title">
                        <div className="bot-notification-section-heading">
                            <div>
                                <h2 id="bot-notification-basic-title">机器人设置</h2>
                                <p>当前{draft.enabled ? '启用' : '停用'} · 启用需业务线和有效凭据。</p>
                            </div>
                            <label className="bot-notification-toggle bot-notification-toggle-labelled">
                                <span>{draft.enabled ? '已启用' : '已停用'}</span>
                                <input
                                    type="checkbox"
                                    role="switch"
                                    aria-label="机器人启用"
                                    checked={draft.enabled}
                                    disabled={saving || Boolean(testingKind)}
                                    onChange={event => updateDraft({ enabled: event.target.checked })}
                                />
                                <span aria-hidden="true" />
                            </label>
                        </div>
                        <div className="bot-notification-form-grid">
                            <label className="bot-notification-field">
                                <span>机器人名称</span>
                                <input
                                    value={draft.name}
                                    maxLength={60}
                                    aria-label="机器人名称"
                                    aria-invalid={Boolean(nameError)}
                                    disabled={saving || Boolean(testingKind)}
                                    onChange={event => updateDraft({ name: event.target.value })}
                                />
                                {nameError && <em role="alert">{nameError}</em>}
                            </label>
                            <label className="bot-notification-field">
                                <span>群备注</span>
                                <input
                                    value={draft.note}
                                    maxLength={160}
                                    aria-label="群备注"
                                    disabled={saving || Boolean(testingKind)}
                                    onChange={event => updateDraft({ note: event.target.value })}
                                />
                            </label>
                        </div>
                        <BusinessLineSelector
                            mode={draft.scopeMode}
                            selectedAccountIds={draft.accountIds}
                            businessLines={businessLines}
                            disabled={saving || Boolean(testingKind)}
                            error={scopeError}
                            onModeChange={scopeMode => updateDraft({ scopeMode, accountIds: scopeMode === 'all' ? [] : draft.accountIds })}
                            onSelectedAccountIdsChange={accountIds => updateDraft({ accountIds })}
                        />
                    </section>

                    <section className="bot-notification-section bot-notification-base-section" aria-label="基础消息配置">
                        <div className="bot-notification-section-heading">
                            <h2>基础通知</h2>
                            <label className="bot-notification-toggle">
                                <input
                                    type="checkbox"
                                    role="switch"
                                    aria-label="基础通知"
                                    checked={draft.baseEnabled}
                                    disabled={saving || Boolean(testingKind)}
                                    onChange={event => updateDraft({ baseEnabled: event.target.checked })}
                                />
                                <span aria-hidden="true" />
                            </label>
                        </div>
                        <NotificationTemplateEditor
                            id="bot-notification-base-template"
                            title="基础消息"
                            description="每个已关闭小时按业务线发送数量通知。"
                            value={draft.messageTemplate}
                            defaultValue={settings.templates.base.defaultTemplate}
                            variables={settings.templates.base.variables}
                            characterLimit={settings.templates.base.limits.templateCharacters}
                            disabled={saving || Boolean(testingKind)}
                            error={baseTemplateError}
                            onChange={messageTemplate => updateDraft({ messageTemplate })}
                        />
                    </section>

                    <AiAnalysisSettings
                        enabled={draft.analysisEnabled}
                        expanded={aiExpanded}
                        threshold={draft.analysisThreshold}
                        primary={draft.primary}
                        fallback={draft.fallback}
                        providers={providers}
                        modelsLoading={modelsLoading}
                        modelsError={modelsError}
                        routeValidationActive={routeValidationActive}
                        primaryError={routeValidationActive ? primaryError : null}
                        fallbackError={routeValidationActive ? fallbackError : null}
                        messageTemplate={draft.analysisMessageTemplate}
                        defaultMessageTemplate={settings.templates.analysis.defaultTemplate}
                        variables={settings.templates.analysis.variables}
                        characterLimit={settings.templates.analysis.limits.templateCharacters}
                        templateError={analysisTemplateError}
                        disabled={saving || Boolean(testingKind)}
                        onEnabledChange={analysisEnabled => updateDraft({ analysisEnabled })}
                        onExpandedChange={setAiExpanded}
                        onThresholdChange={analysisThreshold => updateDraft({ analysisThreshold })}
                        onPrimaryChange={primary => updateDraft({ primary })}
                        onFallbackChange={fallback => updateDraft({ fallback })}
                        onTemplateChange={analysisMessageTemplate => updateDraft({ analysisMessageTemplate })}
                    />

                    <NotificationCredentials
                        webhookUrl={draft.webhookUrl}
                        signingSecret={draft.signingSecret}
                        clearSigningSecret={draft.clearSigningSecret}
                        webhookConfigured={Boolean(currentRobot?.webhook.configured)}
                        webhookMasked={currentRobot?.webhook.masked || null}
                        signingSecretConfigured={Boolean(currentRobot?.signingSecretConfigured)}
                        webhookError={webhookError}
                        signingSecretError={signingSecretError}
                        disabled={saving || Boolean(testingKind)}
                        onWebhookUrlChange={webhookUrl => updateDraft({ webhookUrl })}
                        onSigningSecretChange={signingSecret => updateDraft({ signingSecret, ...(signingSecret ? { clearSigningSecret: false } : {}) })}
                        onClearSigningSecretChange={clearSigningSecret => updateDraft({
                            clearSigningSecret,
                            ...(clearSigningSecret ? { signingSecret: '' } : {}),
                        })}
                    />

                    <DeliveryLog
                        deliveries={deliveries}
                        loading={deliveriesLoading}
                        error={deliveriesError}
                        onRefresh={() => loadDeliveries(false)}
                    />
                </div>

                <aside className="bot-notification-editor-side">
                    <NotificationPreview
                        activeKind={activePreviewKind}
                        base={basePreview}
                        analysis={analysisPreview}
                        baseDirty={dirty}
                        analysisDirty={dirty}
                        onKindChange={setActivePreviewKind}
                    />
                    <div className="bot-notification-editor-summary">
                        <h3>测试与版本</h3>
                        <p>{isNew ? '保存后可测试。' : `版本 v${currentRobot?.configVersion} · ${currentRobot?.enabled ? '启用' : '停用'}`}</p>
                        <p>{lastTest ? `最近测试：${testStatusMessage(lastTest)}` : '暂无测试记录'}</p>
                        {cooldownMessage && <p>{cooldownMessage}</p>}
                        {recoveringTest && <p>正在刷新测试结果，不会重复发送。</p>}
                        <p>{currentRobot?.effectiveAt ? `普通配置 ${formatDateTime(currentRobot.effectiveAt)} 生效` : '新增启用从下一完整小时生效'}</p>
                    </div>
                </aside>
            </div>

            <div className="bot-notification-action-bar">
                <div className="bot-notification-action-state" aria-live="polite">
                    {dirty || isNew ? <span className="is-dirty">有未保存修改</span> : <span>当前为已保存配置</span>}
                    <small>{previewsCurrent ? '模板预览已校验。' : '等待模板预览校验。'}</small>
                </div>
                <div className="bot-notification-actions">
                    <div className="bot-notification-test-menu-wrap">
                        <button
                            type="button"
                            className="bot-notification-secondary"
                            disabled={!canTest}
                            aria-haspopup="menu"
                            aria-expanded={testMenuOpen}
                            onClick={() => setTestMenuOpen(previous => !previous)}
                        >
                            {testingKind ? <Loader size={15} className="bot-notification-spin" /> : <Send size={15} />}
                            {testingKind ? '测试中...' : '发送测试'}
                            <ChevronDown size={14} aria-hidden="true" />
                        </button>
                        {testMenuOpen && (
                            <div className="bot-notification-test-menu" role="menu">
                                <button type="button" role="menuitem" onClick={() => void handleTest('base')}>基础通知测试</button>
                                <button type="button" role="menuitem" onClick={() => void handleTest('analysis')}>高峰分析测试</button>
                            </div>
                        )}
                    </div>
                    <button type="button" className="bot-notification-primary" disabled={!canSave} onClick={() => void handleSave()}>
                        {saving ? <Loader size={15} className="bot-notification-spin" /> : <Save size={15} />}
                        {saving ? '保存中...' : '保存机器人'}
                    </button>
                </div>
            </div>

            <div className="bot-notification-notice-slot" aria-live="polite" aria-atomic="true">
                {error && (
                    <div className="bot-notification-notice error">
                        <AlertCircle size={15} aria-hidden="true" />
                        <span>{error}</span>
                        {conflict && currentRobot && (
                            <button type="button" disabled={conflictLatestLoading} onClick={() => void handleViewConflictLatest()}>
                                {conflictLatestLoading ? '读取中...' : '查看当前版本'}
                            </button>
                        )}
                    </div>
                )}
                {conflict && conflictLatestError && (
                    <div className="bot-notification-notice error" role="alert">
                        <AlertCircle size={15} aria-hidden="true" />
                        <span>{conflictLatestError}</span>
                    </div>
                )}
                {!error && feedback && (
                    <div className={`bot-notification-notice ${feedback.tone}`} role={feedback.tone === 'error' ? 'alert' : 'status'}>
                        <FeedbackIcon tone={feedback.tone} />
                        <span>{feedback.message}</span>
                    </div>
                )}
            </div>

            {conflict && conflictLatest && (
                <section className="bot-notification-conflict-panel" aria-label="当前版本对比">
                    <div className="bot-notification-conflict-heading">
                        <div>
                            <h3>当前版本 v{conflictLatest.configVersion}</h3>
                            <p>草稿仍保留，选择下一步前不会改动。</p>
                        </div>
                        <span>更新于 {formatDateTime(conflictLatest.updatedAt)}</span>
                    </div>
                    <div className="bot-notification-conflict-grid" role="table" aria-label="草稿与当前版本差异">
                        <div className="bot-notification-conflict-row is-head" role="row">
                            <span role="columnheader">字段</span>
                            <span role="columnheader">本地草稿</span>
                            <span role="columnheader">当前版本</span>
                        </div>
                        {conflictRows.map(row => {
                            const changed = row.draft !== row.latest;
                            return (
                                <div className={`bot-notification-conflict-row${changed ? ' is-changed' : ''}`} role="row" key={row.label}>
                                    <span role="cell">{row.label}</span>
                                    {row.multiline ? <pre role="cell">{row.draft}</pre> : <strong role="cell">{row.draft}</strong>}
                                    {row.multiline ? <pre role="cell">{row.latest}</pre> : <strong role="cell">{row.latest}</strong>}
                                </div>
                            );
                        })}
                    </div>
                    <div className="bot-notification-conflict-actions">
                        <button type="button" className="bot-notification-secondary" disabled={saving} onClick={handleLoadConflictLatest}>
                            载入最新配置
                        </button>
                        <button type="button" className="bot-notification-primary" disabled={saving} onClick={() => void handleOverrideConflictLatest()}>
                            {saving ? '保存中...' : '以草稿覆盖最新配置'}
                        </button>
                    </div>
                </section>
            )}
        </section>
    );
}
