import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, BellRing, ListChecks, Loader, RefreshCw, Settings2 } from 'lucide-react';

import {
    api,
    BotNotificationApiError,
    type BotNotificationAiProvider,
    type BotNotificationBusinessLine,
    type BotNotificationDelivery,
    type BotNotificationListResponse,
    type BotNotificationRobot,
    type BotNotificationRobotListParams,
    type BotNotificationRobotStatusFilter,
    type BotNotificationSettings,
} from '../api/client';
import {
    DeliveryLog,
    GlobalSettings,
    RobotDeleteDialog,
    RobotEditor,
    RobotList,
    UnsavedChangesDialog,
    draftFromRobotCopy,
    type RobotDraft,
} from './bot-notification';
import './BotNotificationConfig.css';

interface RobotFilters {
    q: string;
    status: BotNotificationRobotStatusFilter;
    businessLineId: number | null;
}

type TabKey = 'robots' | 'deliveries' | 'settings';
type NoticeTone = 'success' | 'error' | 'warning' | 'pending';

interface PageNotice {
    tone: NoticeTone;
    message: string;
}

interface EditingState {
    robot: BotNotificationRobot | null;
    newKey?: string;
    initialDraft?: Partial<RobotDraft>;
}

const ROBOT_PAGE_LIMIT = 20;
const DEFAULT_FILTERS: RobotFilters = { q: '', status: 'all', businessLineId: null };

function errorMessage(error: unknown, fallback: string): string {
    return error instanceof BotNotificationApiError ? error.message : fallback;
}

function newDraftKey(): string {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `new-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeFilters(filters: RobotFilters, cursor?: string | null): BotNotificationRobotListParams {
    return {
        q: filters.q.trim(),
        status: filters.status,
        businessLineId: filters.businessLineId,
        ...(cursor ? { cursor } : {}),
        limit: ROBOT_PAGE_LIMIT,
    };
}

export default function BotNotificationConfig() {
    const [settings, setSettings] = useState<BotNotificationSettings | null>(null);
    const [globalEnabledDraft, setGlobalEnabledDraft] = useState<boolean | null>(null);
    const [businessLines, setBusinessLines] = useState<BotNotificationBusinessLine[]>([]);
    const [providers, setProviders] = useState<BotNotificationAiProvider[]>([]);
    const [robotsResult, setRobotsResult] = useState<BotNotificationListResponse<BotNotificationRobot>>({
        items: [],
        nextCursor: null,
        total: 0,
    });
    const [filters, setFilters] = useState<RobotFilters>(DEFAULT_FILTERS);
    const [activeTab, setActiveTab] = useState<TabKey>('robots');
    const [editing, setEditing] = useState<EditingState | null>(null);
    const [deleteTarget, setDeleteTarget] = useState<BotNotificationRobot | null>(null);
    const [pendingNavigation, setPendingNavigation] = useState<(() => void) | null>(null);
    const [editorDirty, setEditorDirty] = useState(false);
    const [loading, setLoading] = useState(true);
    const [robotsLoading, setRobotsLoading] = useState(false);
    const [modelsLoading, setModelsLoading] = useState(false);
    const [globalSaving, setGlobalSaving] = useState(false);
    const [deleteBusy, setDeleteBusy] = useState(false);
    const [loadError, setLoadError] = useState('');
    const [robotsError, setRobotsError] = useState<string | null>(null);
    const [modelsError, setModelsError] = useState<string | null>(null);
    const [notice, setNotice] = useState<PageNotice | null>(null);
    const [globalDeliveries, setGlobalDeliveries] = useState<BotNotificationListResponse<BotNotificationDelivery>>({
        items: [],
        nextCursor: null,
        total: 0,
    });
    const [globalDeliveriesLoading, setGlobalDeliveriesLoading] = useState(false);
    const [globalDeliveriesError, setGlobalDeliveriesError] = useState<string | null>(null);
    const requestSequence = useRef(0);
    const robotsAbortRef = useRef<AbortController | null>(null);
    const detailAbortRef = useRef<AbortController | null>(null);

    const serviceStateLabel = settings?.enabled ? '服务已开启' : '服务已关闭';

    const applyRobotsResult = useCallback((result: BotNotificationListResponse<BotNotificationRobot>, append = false): void => {
        setRobotsResult(previous => ({
            items: append ? [...previous.items, ...result.items] : result.items,
            nextCursor: result.nextCursor,
            total: result.total,
        }));
    }, []);

    const loadRobots = useCallback(async (cursor?: string | null, append = false): Promise<void> => {
        robotsAbortRef.current?.abort();
        const controller = new AbortController();
        robotsAbortRef.current = controller;
        setRobotsLoading(true);
        setRobotsError(null);
        try {
            const result = await api.getBotNotificationRobots(normalizeFilters(filters, cursor), { signal: controller.signal });
            if (!controller.signal.aborted) applyRobotsResult(result, append);
        } catch (error) {
            if (!controller.signal.aborted) setRobotsError(errorMessage(error, '获取机器人列表失败'));
        } finally {
            if (!controller.signal.aborted) setRobotsLoading(false);
        }
    }, [applyRobotsResult, filters]);

    const loadGlobalDeliveries = useCallback(async (): Promise<void> => {
        setGlobalDeliveriesLoading(true);
        setGlobalDeliveriesError(null);
        try {
            const result = await api.getBotNotificationDeliveries({ limit: 20 });
            setGlobalDeliveries(result);
        } catch (error) {
            setGlobalDeliveriesError(errorMessage(error, '获取全局投递记录失败'));
        } finally {
            setGlobalDeliveriesLoading(false);
        }
    }, []);

    const loadInitial = useCallback(async (): Promise<void> => {
        const sequence = ++requestSequence.current;
        setLoading(true);
        setModelsLoading(true);
        setLoadError('');
        setModelsError(null);
        const [settingsResult, businessLinesResult, robotsListResult, modelsResult] = await Promise.allSettled([
            api.getBotNotificationSettings(),
            api.getBotNotificationBusinessLines(),
            api.getBotNotificationRobots(normalizeFilters(DEFAULT_FILTERS)),
            api.getBotNotificationAiModels(),
        ]);
        if (requestSequence.current !== sequence) return;

        if (settingsResult.status === 'fulfilled') {
            setSettings(settingsResult.value);
            setGlobalEnabledDraft(settingsResult.value.enabled);
        } else {
            setLoadError(errorMessage(settingsResult.reason, '获取机器人通知全局设置失败'));
        }

        if (businessLinesResult.status === 'fulfilled') setBusinessLines(businessLinesResult.value);
        if (robotsListResult.status === 'fulfilled') applyRobotsResult(robotsListResult.value);
        else setRobotsError(errorMessage(robotsListResult.reason, '获取机器人列表失败'));
        if (modelsResult.status === 'fulfilled') setProviders(modelsResult.value);
        else {
            setProviders([]);
            setModelsError(errorMessage(modelsResult.reason, '获取可用 AI 模型失败'));
        }
        setModelsLoading(false);
        setLoading(false);
    }, [applyRobotsResult]);

    useEffect(() => {
        void loadInitial();
        return () => {
            requestSequence.current += 1;
            robotsAbortRef.current?.abort();
            detailAbortRef.current?.abort();
        };
    }, [loadInitial]);

    const guardedNavigation = useCallback((next: () => void): void => {
        if (editing && editorDirty) {
            setPendingNavigation(() => next);
            return;
        }
        next();
    }, [editing, editorDirty]);

    const openRobot = useCallback((robot: BotNotificationRobot): void => {
        guardedNavigation(() => {
            detailAbortRef.current?.abort();
            const controller = new AbortController();
            detailAbortRef.current = controller;
            setNotice(null);
            void api.getBotNotificationRobot(robot.id, { signal: controller.signal })
                .then(detail => {
                    if (!controller.signal.aborted) setEditing({ robot: detail });
                })
                .catch(error => {
                    if (!controller.signal.aborted) setNotice({ tone: 'error', message: errorMessage(error, '获取机器人详情失败') });
                });
        });
    }, [guardedNavigation]);

    const startCreate = useCallback((): void => {
        guardedNavigation(() => setEditing({ robot: null, newKey: newDraftKey() }));
    }, [guardedNavigation]);

    const startCopy = useCallback((robot: BotNotificationRobot): void => {
        if (!settings) return;
        guardedNavigation(() => setEditing({
            robot: null,
            newKey: newDraftKey(),
            initialDraft: draftFromRobotCopy(robot, settings),
        }));
    }, [guardedNavigation, settings]);

    const upsertRobotInList = useCallback((robot: BotNotificationRobot): void => {
        setRobotsResult(previous => {
            const exists = previous.items.some(item => item.id === robot.id);
            return {
                ...previous,
                items: exists
                    ? previous.items.map(item => (item.id === robot.id ? robot : item))
                    : [robot, ...previous.items],
                total: exists ? previous.total : previous.total + 1,
            };
        });
        setEditing({ robot });
    }, []);

    const handleDelete = useCallback(async (robot: BotNotificationRobot): Promise<void> => {
        setDeleteBusy(true);
        setNotice(null);
        try {
            await api.deleteBotNotificationRobot(robot.id, robot.configVersion);
            setRobotsResult(previous => ({
                ...previous,
                items: previous.items.filter(item => item.id !== robot.id),
                total: Math.max(0, previous.total - 1),
            }));
            setDeleteTarget(null);
            setNotice({ tone: 'success', message: `已删除 ${robot.name}。` });
        } catch (error) {
            setNotice({ tone: 'error', message: errorMessage(error, '删除机器人失败') });
        } finally {
            setDeleteBusy(false);
        }
    }, []);

    const handleGlobalSave = useCallback(async (): Promise<void> => {
        if (!settings || globalEnabledDraft === null) return;
        setGlobalSaving(true);
        setNotice(null);
        try {
            const nextSettings = await api.updateBotNotificationSettings({
                expectedConfigVersion: settings.configVersion,
                enabled: globalEnabledDraft,
            }, {});
            setSettings(nextSettings);
            setGlobalEnabledDraft(nextSettings.enabled);
            setNotice({ tone: 'success', message: '全局设置已保存。' });
        } catch (error) {
            setNotice({ tone: 'error', message: errorMessage(error, '保存全局设置失败') });
        } finally {
            setGlobalSaving(false);
        }
    }, [globalEnabledDraft, settings]);

    const tabButtons = useMemo<Array<{ key: TabKey; label: string; icon: typeof ListChecks }>>(() => [
        { key: 'robots', label: '机器人列表', icon: ListChecks },
        { key: 'deliveries', label: '全部投递记录', icon: BellRing },
        { key: 'settings', label: '全局设置', icon: Settings2 },
    ], []);

    if (loading && !settings) {
        return (
            <section className="bot-notification-page" aria-label="机器人通知" aria-busy="true">
                <div className="bot-notification-skeleton-header" />
                <div className="bot-notification-skeleton-grid"><div /><div /><div /></div>
            </section>
        );
    }

    if (!settings) {
        return (
            <section className="bot-notification-page bot-notification-load-error" aria-labelledby="bot-notification-title">
                <AlertCircle size={24} aria-hidden="true" />
                <h1 id="bot-notification-title">机器人通知加载失败</h1>
                <p>{loadError || '未获取到全局设置。'}</p>
                <button type="button" onClick={() => void loadInitial()}><RefreshCw size={15} />重新加载</button>
            </section>
        );
    }

    return (
        <section className="bot-notification-page" aria-labelledby="bot-notification-title">
            <header className="bot-notification-header">
                <div className="bot-notification-title-wrap">
                    <span className="bot-notification-title-icon" aria-hidden="true"><BellRing size={18} /></span>
                    <div>
                        <h1 id="bot-notification-title">机器人通知</h1>
                        <p>{`Asia/Shanghai · 已显示 ${robotsResult.items.length}/${robotsResult.total} 个 · ${serviceStateLabel}`}</p>
                    </div>
                </div>
                {settings && (
                    <dl className="bot-notification-header-status" aria-label="机器人通知概览">
                        <div>
                            <dt>总开关</dt>
                            <dd className={settings.enabled ? 'is-success' : 'is-muted'}><span className="bot-notification-status-dot" aria-hidden="true" />{serviceStateLabel}</dd>
                        </div>
                        <div>
                            <dt>机器人</dt>
                            <dd>{robotsResult.total} 个</dd>
                        </div>
                        <div>
                            <dt>全局版本</dt>
                            <dd className="is-mono">v{settings.configVersion}</dd>
                        </div>
                        <div>
                            <dt>时区</dt>
                            <dd>Asia/Shanghai</dd>
                        </div>
                    </dl>
                )}
            </header>

            <nav className="bot-notification-tabs" aria-label="机器人通知视图">
                {tabButtons.map(tab => {
                    const Icon = tab.icon;
                    return (
                        <button
                            key={tab.key}
                            type="button"
                            role="tab"
                            aria-selected={activeTab === tab.key && !editing}
                            onClick={() => guardedNavigation(() => {
                                setEditing(null);
                                setActiveTab(tab.key);
                                if (tab.key === 'deliveries') void loadGlobalDeliveries();
                            })}
                        >
                            <Icon size={15} />{tab.label}
                        </button>
                    );
                })}
            </nav>

            {notice && (
                <div className="bot-notification-notice-slot" aria-live="polite" aria-atomic="true">
                    <div className={`bot-notification-notice ${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
                        <span>{notice.message}</span>
                    </div>
                </div>
            )}

            {editing ? (
                <RobotEditor
                    robot={editing.robot}
                    settings={settings}
                    businessLines={businessLines}
                    providers={providers}
                    modelsLoading={modelsLoading}
                    modelsError={modelsError}
                    newKey={editing.newKey}
                    initialDraft={editing.initialDraft}
                    onBack={() => guardedNavigation(() => setEditing(null))}
                    onSaved={upsertRobotInList}
                    onCreated={upsertRobotInList}
                    onDirtyChange={setEditorDirty}
                />
            ) : activeTab === 'settings' ? (
                <GlobalSettings
                    settings={settings}
                    draftEnabled={globalEnabledDraft ?? settings.enabled}
                    saving={globalSaving}
                    onDraftEnabledChange={setGlobalEnabledDraft}
                    onSave={() => void handleGlobalSave()}
                />
            ) : activeTab === 'deliveries' ? (
                <DeliveryLog
                    deliveries={globalDeliveries.items}
                    loading={globalDeliveriesLoading}
                    error={globalDeliveriesError}
                    onRefresh={() => void loadGlobalDeliveries()}
                />
            ) : (
                <RobotList
                    robots={robotsResult.items}
                    businessLines={businessLines}
                    providers={providers}
                    loading={robotsLoading}
                    error={robotsError}
                    nextCursor={robotsResult.nextCursor}
                    total={robotsResult.total}
                    filters={filters}
                    onFiltersChange={setFilters}
                    onApplyFilters={() => void loadRobots(null, false)}
                    onNextPage={() => void loadRobots(robotsResult.nextCursor, true)}
                    onRefresh={() => void loadRobots(null, false)}
                    onCreate={startCreate}
                    onConfigure={openRobot}
                    onCopy={startCopy}
                    onDelete={setDeleteTarget}
                />
            )}

            {deleteTarget && (
                <RobotDeleteDialog
                    robot={deleteTarget}
                    busy={deleteBusy}
                    onCancel={() => setDeleteTarget(null)}
                    onConfirm={robot => void handleDelete(robot)}
                />
            )}
            <UnsavedChangesDialog
                open={Boolean(pendingNavigation)}
                onCancel={() => setPendingNavigation(null)}
                onDiscard={() => {
                    const next = pendingNavigation;
                    setPendingNavigation(null);
                    setEditorDirty(false);
                    next?.();
                }}
            />
            {(loading || modelsLoading) && <span className="bot-notification-visually-hidden"><Loader size={1} />正在加载</span>}
        </section>
    );
}
