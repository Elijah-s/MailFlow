import { useState, useEffect, useRef } from 'react';
import { Save, Plus, Trash2, Edit2, Globe, ShieldAlert, Zap, Server, Copy, CheckCheck, Check, Search } from 'lucide-react';
import { requestScopedAccessToken } from '../utils/scopedAccessToken';
import { setLastKnownTargetLanguage } from '../utils/translationLocalCache';
import { DataPageTop } from './dataPage/DataPage';
import { SettingsTabs, SideSheet, Field, FieldGroup, StatusDot } from './settingsPage/SettingsPage';
import type { SettingsTab } from './settingsPage/SettingsPage';
import type { FeatureFlags } from '../auth/authorizationCore';
import './AIConfig.css';

interface AIProvider {
    id: string;
    name: string;
    type: 'openai' | 'deepseek' | 'custom';
    apiKey: string;
    baseUrl: string;
    models: string[];
    maxTokens: number;
    sendMaxTokens?: boolean;
    isActive: boolean;
}

interface FeatureAssignment {
    translation: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    polish: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    analysis: { providerId: string; model: string; enabled: boolean };
    spamFilter: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    threadSummary: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    knowledge: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    replySuggestion: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    replySuggestionLight: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
}

// Spam log item type
interface SpamLogStats {
    total?: number;
    stuckCount?: number;
}

interface SpamLogItem {
    id: number;
    time: string;
    date: string;
    sender: string;
    subject: string;
    isSpam: boolean;
    confidence: number;
    reason: string;
    action: string;
    restoreReview?: boolean;
    folder: string;
}

// Spam-log action labels come from the API; keep tone aligned with the action.
const SPAM_LOG_TONE: Record<string, 'ok' | 'warn' | 'error' | 'off'> = {
    '已救回': 'ok',
    '待确认': 'warn',
    '确认垃圾': 'error',
    '未救回': 'off',
};

const DEFAULT_PROVIDERS = {
    openai: {
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        models: ['gpt-4o', 'gpt-4-turbo', 'gpt-3.5-turbo'],
    },
    deepseek: {
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        models: ['deepseek-chat', 'deepseek-coder'],
    },
};

const DEFAULT_FEATURE_ASSIGNMENT: FeatureAssignment = {
    translation: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    polish: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    analysis: { providerId: '', model: '', enabled: false },
    spamFilter: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    threadSummary: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    knowledge: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    replySuggestion: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    replySuggestionLight: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
};

type AiTab = 'features' | 'providers' | 'logs';
type FallbackFeature = Exclude<RoutableFeature, 'analysis'>;
type RoutableFeature = 'translation' | 'polish' | 'analysis' | 'spamFilter' | 'threadSummary' | 'knowledge' | 'replySuggestion' | 'replySuggestionLight';

function normalizeFeatureAssignment(value?: Partial<FeatureAssignment>): FeatureAssignment {
    return {
        translation: { ...DEFAULT_FEATURE_ASSIGNMENT.translation, ...(value?.translation || {}) },
        polish: { ...DEFAULT_FEATURE_ASSIGNMENT.polish, ...(value?.polish || {}) },
        analysis: { ...DEFAULT_FEATURE_ASSIGNMENT.analysis, ...(value?.analysis || {}) },
        spamFilter: { ...DEFAULT_FEATURE_ASSIGNMENT.spamFilter, ...(value?.spamFilter || {}) },
        threadSummary: { ...DEFAULT_FEATURE_ASSIGNMENT.threadSummary, ...(value?.threadSummary || {}) },
        knowledge: { ...DEFAULT_FEATURE_ASSIGNMENT.knowledge, ...(value?.knowledge || {}) },
        replySuggestion: { ...DEFAULT_FEATURE_ASSIGNMENT.replySuggestion, ...(value?.replySuggestion || {}) },
        replySuggestionLight: { ...DEFAULT_FEATURE_ASSIGNMENT.replySuggestionLight, ...(value?.replySuggestionLight || {}) },
    };
}

interface AIConfigProps {
    readOnly?: boolean;
    features?: FeatureFlags;
}

export default function AIConfig({ readOnly = false, features }: AIConfigProps) {
    const [providers, setProviders] = useState<AIProvider[]>([]);
    const [editingProvider, setEditingProvider] = useState<AIProvider | null>(null);
    const [showAddModal, setShowAddModal] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
    const [targetLanguage, setTargetLanguage] = useState('zh-CN');
    const [featureAssignment, setFeatureAssignment] = useState<FeatureAssignment>(DEFAULT_FEATURE_ASSIGNMENT);

    const isReadOnly = readOnly;

    const [testingProvider, setTestingProvider] = useState<string | null>(null);
    const [testResults, setTestResults] = useState<Record<string, { success: boolean; message: string; responseTime?: number }>>({});
    const [providerModelsLoading, setProviderModelsLoading] = useState(false);
    const [providerModelsError, setProviderModelsError] = useState<string | null>(null);
    const [availableProviderModels, setAvailableProviderModels] = useState<string[]>([]);
    const fetchModelsDebounceRef = useRef<number | null>(null);
    const spamStreamRef = useRef<EventSource | null>(null);
    const timeoutsRef = useRef<Set<number>>(new Set());

    const scheduleTimeout = (callback: () => void, ms: number) => {
        const id = window.setTimeout(() => {
            timeoutsRef.current.delete(id);
            callback();
        }, ms);
        timeoutsRef.current.add(id);
        return id;
    };

    useEffect(() => {
        const timers = timeoutsRef.current;
        return () => {
            spamStreamRef.current?.close();
            spamStreamRef.current = null;
            if (fetchModelsDebounceRef.current !== null) {
                window.clearTimeout(fetchModelsDebounceRef.current);
                fetchModelsDebounceRef.current = null;
            }
            for (const timerId of timers) {
                window.clearTimeout(timerId);
            }
            timers.clear();
        };
    }, []);

    // Spam logs state (real data from API) with pagination
    const [spamLogs, setSpamLogs] = useState<SpamLogItem[]>([]);
    const [logsLoading, setLogsLoading] = useState(true);
    const [totalRecords, setTotalRecords] = useState(0);
    const [stuckCount, setStuckCount] = useState(0);
    const [currentPage, setCurrentPage] = useState(1);
    const [copiedEmail, setCopiedEmail] = useState<string | null>(null);
    const [runningSpamFilter, setRunningSpamFilter] = useState(false);
    // Analysis progress state
    const [analysisProgress, setAnalysisProgress] = useState<{
        status: 'idle' | 'running' | 'complete' | 'no_pending';
        current: number;
        total: number;
        analyzed: number;
        moved: number;
    }>({ status: 'idle', current: 0, total: 0, analyzed: 0, moved: 0 });

    const [tab, setTab] = useState<AiTab>('features');

    const LOGS_PER_PAGE = 20;

    useEffect(() => { loadConfig(); loadSpamLogs(); }, []);

    // Auto-load model list when opening the edit modal (for existing providers),
    // and debounce-fetch when adding a new provider (after baseUrl + apiKey filled).
    useEffect(() => {
        if (!showAddModal || !editingProvider) return;

        setProviderModelsError(null);
        setAvailableProviderModels(editingProvider.models || []);

        const isExistingProvider = providers.some(p => p.id === editingProvider.id);
        if (isExistingProvider) {
            fetchProviderModels();
            return;
        }

        if (!editingProvider.baseUrl || !editingProvider.apiKey) return;
        if (editingProvider.apiKey.startsWith('***')) return;

        if (fetchModelsDebounceRef.current) window.clearTimeout(fetchModelsDebounceRef.current);
        fetchModelsDebounceRef.current = window.setTimeout(() => {
            fetchProviderModels();
        }, 700);

        return () => {
            if (fetchModelsDebounceRef.current) window.clearTimeout(fetchModelsDebounceRef.current);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showAddModal, editingProvider?.id, editingProvider?.baseUrl, editingProvider?.apiKey]);

    const fetchProviderModels = async () => {
        if (!editingProvider) return;

        const token = localStorage.getItem('token');
        // 判断是否属于已保存到后端的 provider：
        // 即使前端 state 中已有该 provider，如果 apiKey 非掩码（未保存过），
        // 后端也找不到它，必须回退为发送 baseUrl + apiKey。
        const hasRealApiKey = editingProvider.apiKey && !editingProvider.apiKey.startsWith('***');
        const isExistingProvider = providers.some(p => p.id === editingProvider.id);
        const useProviderId = isExistingProvider && !hasRealApiKey;

        const payload: Record<string, string> = useProviderId
            ? { providerId: editingProvider.id }
            : { baseUrl: editingProvider.baseUrl, apiKey: editingProvider.apiKey };

        if (!payload.providerId && (!payload.baseUrl || !payload.apiKey)) {
            setProviderModelsError('请先填写 Base URL 和 API Key');
            return;
        }

        try {
            setProviderModelsLoading(true);
            setProviderModelsError(null);

            const response = await fetch('/api/ai/provider-models', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                },
                body: JSON.stringify(payload),
            });

            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data?.success) {
                const msg = data?.error || '获取模型列表失败';
                throw new Error(msg);
            }

            const models = Array.isArray(data.models) ? data.models : [];
            setAvailableProviderModels(models);
            setEditingProvider(prev => (prev ? { ...prev, models } : prev));
        } catch (e: unknown) {
            setProviderModelsError(e instanceof Error ? e.message : '获取模型列表失败');
        } finally {
            setProviderModelsLoading(false);
        }
    };

    // Load spam filter logs from API
    // The server pages the full history; only the requested page is fetched.
    const loadSpamLogs = async (page = 1) => {
        try {
            setLogsLoading(true);
            const token = localStorage.getItem('token');
            const response = await fetch(`/api/ai/spam-logs?limit=${LOGS_PER_PAGE}&offset=${(page - 1) * LOGS_PER_PAGE}`, {
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });
            if (response.ok) {
                const data = await response.json();
                setSpamLogs(data.logs || []);
                setTotalRecords(data.stats?.total || data.logs?.length || 0);
                setStuckCount(Number((data.stats as SpamLogStats | undefined)?.stuckCount) || 0);
                setCurrentPage(page);
            }
        } catch (error) {
            console.error('Failed to load spam logs:', error);
        } finally {
            setLogsLoading(false);
        }
    };

    // Pagination helpers
    const totalPages = Math.max(1, Math.ceil(totalRecords / LOGS_PER_PAGE));
    const paginatedLogs = spamLogs;

    // Copy email with feedback (matching MailDetail style)
    const handleCopyEmail = async (email: string) => {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(email);
            } else {
                const textarea = document.createElement('textarea');
                textarea.value = email;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                document.body.removeChild(textarea);
            }
            setCopiedEmail(email);
            scheduleTimeout(() => setCopiedEmail(null), 2000);
        } catch (err) {
            console.error('Failed to copy email:', err);
        }
    };

    const loadConfig = async () => {
        try {
            const token = localStorage.getItem('token');
            const response = await fetch('/api/ai-config', {
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });
            if (response.ok) {
                const data = await response.json();
                setProviders(data.providers || []);
                const nextLang = data.targetLanguage || 'zh-CN';
                setTargetLanguage(nextLang);
                setLastKnownTargetLanguage(nextLang);
                setFeatureAssignment(normalizeFeatureAssignment(data.featureAssignment));
            }
        } catch (error) {
            console.error('Failed to load AI config:', error);
        }
    };

    const handleSave = async () => {
        try {
            setSaving(true);
            setSaveStatus('idle');
            const token = localStorage.getItem('token');
            const response = await fetch('/api/ai-config', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                },
                body: JSON.stringify({ providers, targetLanguage, featureAssignment }),
            });
            if (!response.ok) throw new Error('Save failed');
            setLastKnownTargetLanguage(targetLanguage);
            setSaveStatus('success');
            scheduleTimeout(() => setSaveStatus('idle'), 3000);
        } catch (error) {
            console.error('Failed to save config:', error);
            setSaveStatus('error');
        } finally {
            setSaving(false);
        }
    };

    const handleFeatureProviderChange = (feature: RoutableFeature, providerId: string) => {
        const provider = providers.find(p => p.id === providerId);
        setFeatureAssignment(prev => ({
            ...prev,
            [feature]: { ...prev[feature], providerId, model: provider?.models?.[0] || '' }
        }));
    };

    const handleFeatureModelChange = (feature: RoutableFeature, model: string) => {
        setFeatureAssignment(prev => ({
            ...prev,
            [feature]: { ...prev[feature], model }
        }));
    };

    const getProviderModels = (providerId: string): string[] => {
        return providers.find(p => p.id === providerId)?.models || [];
    };

    const patchFeature = (feature: RoutableFeature, patch: Partial<FeatureAssignment[RoutableFeature]>) => {
        setFeatureAssignment(prev => ({ ...prev, [feature]: { ...prev[feature], ...patch } }));
    };

    const handleFallbackProviderChange = (feature: FallbackFeature, providerId: string) => {
        const provider = providers.find(p => p.id === providerId);
        patchFeature(feature, { fallbackProviderId: providerId, fallbackModel: providerId ? (provider?.models?.[0] || '') : '' });
    };

    // Keep a saved model visible even if its provider no longer lists it.
    const modelOptions = (providerId: string, current: string): string[] => {
        const list = getProviderModels(providerId);
        return current && !list.includes(current) ? [current, ...list] : list;
    };

    const renderProviderSelect = (label: string, value: string, onChange: (v: string) => void, placeholder: string) => (
        <select
            className="sp-select"
            aria-label={label}
            value={value}
            disabled={isReadOnly}
            onChange={e => onChange(e.target.value)}
        >
            <option value="">{placeholder}</option>
            {providers.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
            ))}
        </select>
    );

    const renderModelSelect = (label: string, providerId: string, value: string, onChange: (v: string) => void) => (
        <select
            className="sp-select"
            aria-label={label}
            value={value}
            disabled={!providerId || isReadOnly}
            onChange={e => onChange(e.target.value)}
        >
            <option value="">选择模型...</option>
            {modelOptions(providerId, value).map(m => (
                <option key={m} value={m}>{m}</option>
            ))}
        </select>
    );

    const ALL_FEATURE_ROWS: { key: RoutableFeature; name: string; desc: string; fallback: boolean }[] = [
        { key: 'translation', name: '翻译功能', desc: '邮件正文多语言翻译', fallback: true },
        { key: 'polish', name: '智能润色', desc: '回复草稿优化润色', fallback: true },
        { key: 'knowledge', name: '知识库 AI', desc: '收件箱知识库分析与问答；留空时沿用智能润色', fallback: true },
        { key: 'replySuggestion', name: 'AI 建议回复', desc: '新来信后台起草建议回复（写草稿、比对打分）；单独设置，不沿用其他模型，留空则不生成', fallback: true },
        { key: 'replySuggestionLight', name: 'AI 建议回复 · 简单步骤', desc: '提炼问题、分类判断、比对时翻译客服回复；留空则沿用「AI 建议回复」的模型', fallback: true },
        { key: 'threadSummary', name: '线程摘要', desc: '往来记录历史摘要；留空时沿用翻译功能配置', fallback: false },
        { key: 'spamFilter', name: '垃圾过滤', desc: '智能识别拦截垃圾邮件', fallback: true },
    ];
    const knowledgeEnabled = Boolean(features?.knowledgeEnabled);
    const aiReplyEnabled = knowledgeEnabled && Boolean(features?.aiReplySuggestionsEnabled);
    const FEATURE_ROWS = ALL_FEATURE_ROWS.filter(row => {
        if (row.key === 'knowledge') return knowledgeEnabled;
        if (row.key === 'replySuggestion' || row.key === 'replySuggestionLight') return aiReplyEnabled;
        return true;
    });

    const handleAddProvider = (type: 'openai' | 'deepseek' | 'custom') => {
        const defaults = type === 'custom' ? null : DEFAULT_PROVIDERS[type];
        setEditingProvider({
            id: Date.now().toString(),
            name: defaults?.name || '自定义服务商',
            type,
            apiKey: '',
            baseUrl: defaults?.baseUrl || '',
            models: defaults?.models || [],
            maxTokens: 8192,
            sendMaxTokens: true,
            isActive: true,  // Always enable new providers by default
        });
        setShowAddModal(true);
    };

    const handleSaveProvider = () => {
        if (!editingProvider) return;
        const idx = providers.findIndex(p => p.id === editingProvider.id);
        if (idx >= 0) {
            const updated = [...providers];
            updated[idx] = editingProvider;
            setProviders(updated);
        } else {
            setProviders([...providers, editingProvider]);
        }
        setShowAddModal(false);
        setEditingProvider(null);
    };

    const handleDeleteProvider = (id: string) => setProviders(providers.filter(p => p.id !== id));

    const handleEditProvider = (provider: AIProvider) => {
        setEditingProvider({ ...provider });
        setShowAddModal(true);
    };

    const handleTestProvider = async (provider: AIProvider) => {
        setTestingProvider(provider.id);
        setTestResults(prev => { const u = { ...prev }; delete u[provider.id]; return u; });
        try {
            const token = localStorage.getItem('token');
            // 如果 apiKey 非掩码（未保存到后端），直接发送 baseUrl + apiKey
            // 避免后端因找不到 providerId 返回 404
            const hasRealApiKey = provider.apiKey && !provider.apiKey.startsWith('***');
            const payload = hasRealApiKey
                ? { baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.models?.[0] }
                : { providerId: provider.id };

            const res = await fetch('/api/test-provider', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                },
                body: JSON.stringify(payload),
            });
            const result = await res.json();
            setTestResults(prev => ({
                ...prev,
                [provider.id]: {
                    success: result.success,
                    message: result.success ? `连接成功 (${result.responseTime}ms)` : result.error,
                }
            }));
        } catch (error) {
            setTestResults(prev => ({
                ...prev,
                [provider.id]: { success: false, message: error instanceof Error ? error.message : '测试失败' }
            }));
        } finally {
            setTestingProvider(null);
            scheduleTimeout(() => setTestResults(prev => { const u = { ...prev }; delete u[provider.id]; return u; }), 5000);
        }
    };

    const handleRunSpamFilter = async () => {
        if (runningSpamFilter) return;
        setRunningSpamFilter(true);
        setAnalysisProgress({ status: 'running', current: 0, total: 0, analyzed: 0, moved: 0 });

        spamStreamRef.current?.close();
        spamStreamRef.current = null;

        let eventSource: EventSource;
        try {
            const accessToken = await requestScopedAccessToken('spam_filter_stream');
            eventSource = new EventSource(`/api/ai/run-spam-filter-stream?access_token=${encodeURIComponent(accessToken)}`);
            spamStreamRef.current = eventSource;
        } catch {
            setRunningSpamFilter(false);
            setAnalysisProgress({ status: 'idle', current: 0, total: 0, analyzed: 0, moved: 0 });
            return;
        }

        eventSource.addEventListener('start', (e) => {
            const data = JSON.parse((e as MessageEvent).data);
            setAnalysisProgress(prev => ({ ...prev, total: data.total }));
        });

        eventSource.addEventListener('progress', (e) => {
            const data = JSON.parse((e as MessageEvent).data);
            setAnalysisProgress(prev => ({
                ...prev,
                current: data.current,
                total: data.total
            }));
        });

        eventSource.addEventListener('complete', (e) => {
            const data = JSON.parse((e as MessageEvent).data);
            eventSource.close();
            if (spamStreamRef.current === eventSource) {
                spamStreamRef.current = null;
            }

            if (data.total === 0) {
                setAnalysisProgress({ status: 'no_pending', current: 0, total: 0, analyzed: 0, moved: 0 });
            } else {
                setAnalysisProgress({
                    status: 'complete',
                    current: data.analyzed,
                    total: data.total,
                    analyzed: data.analyzed,
                    moved: data.moved
                });
            }
            void loadSpamLogs();
            setRunningSpamFilter(false);

            // 3秒后恢复初始状态
            scheduleTimeout(() => {
                setAnalysisProgress({ status: 'idle', current: 0, total: 0, analyzed: 0, moved: 0 });
            }, 3000);
        });

        eventSource.addEventListener('error', () => {
            eventSource.close();
            if (spamStreamRef.current === eventSource) {
                spamStreamRef.current = null;
            }
            setRunningSpamFilter(false);
            setAnalysisProgress({ status: 'idle', current: 0, total: 0, analyzed: 0, moved: 0 });
        });
    };

    const tabs: SettingsTab<AiTab>[] = [
        { value: 'features', label: '功能分配' },
        { value: 'providers', label: '服务商', count: providers.length },
        { value: 'logs', label: '垃圾过滤记录' },
    ];

    return (
        <div className="dp settings-ai">
            <DataPageTop
                title="AI 控制中心"
                meta="智能服务编排与监控"
                tools={
                    <>
                        <label className="ai-lang">
                            <Globe size={14} />
                            <span className="dp-tool-label">目标语言</span>
                            <select
                                value={targetLanguage}
                                disabled={isReadOnly}
                                onChange={e => setTargetLanguage(e.target.value)}
                                className="sp-select"
                            >
                                <option value="zh-CN">简体中文</option>
                                <option value="zh-TW">繁体中文</option>
                                <option value="en">English</option>
                                <option value="ja">日本語</option>
                            </select>
                        </label>
                        {saveStatus === 'error' && <span className="sp-status is-error" role="alert"><i aria-hidden="true" />保存失败</span>}
                        {!isReadOnly && (
                            <button
                                className="sp-btn is-primary"
                                onClick={handleSave}
                                disabled={saving || saveStatus === 'success'}
                            >
                                {saving ? (
                                    <span className="ai-spinner" />
                                ) : saveStatus === 'success' ? (
                                    <Check size={15} />
                                ) : (
                                    <Save size={15} />
                                )}
                                <span>
                                    {saving ? '保存中...' : saveStatus === 'success' ? '已保存' : '保存配置'}
                                </span>
                            </button>
                        )}
                    </>
                }
            />

            <SettingsTabs tabs={tabs} value={tab} onChange={setTab} label="AI 控制中心" />

            {tab === 'features' && (
                <section role="tabpanel" aria-label="功能分配">
                    <div className="ai-table-wrap">
                        <table className="dp-table ai-feature-table">
                            <thead>
                                <tr>
                                    <th>功能</th>
                                    <th>主用服务商</th>
                                    <th>主用模型</th>
                                    <th>备用服务商</th>
                                    <th>备用模型</th>
                                </tr>
                            </thead>
                            <tbody>
                                {FEATURE_ROWS.map(row => {
                                    const a = featureAssignment[row.key];
                                    const fb = a as FeatureAssignment[FallbackFeature];
                                    return (
                                        <tr key={row.key}>
                                            <td className="ai-feature-name">
                                                <strong>{row.name}</strong>
                                                <span>{row.desc}</span>
                                            </td>
                                            <td>{renderProviderSelect(`${row.name} 服务商`, a.providerId, v => handleFeatureProviderChange(row.key, v), '选择服务商...')}</td>
                                            <td>{renderModelSelect(`${row.name} 模型`, a.providerId, a.model, v => handleFeatureModelChange(row.key, v))}</td>
                                            {row.fallback ? (
                                                <>
                                                    <td>{renderProviderSelect(`${row.name} 备用服务商`, fb.fallbackProviderId || '', v => handleFallbackProviderChange(row.key as FallbackFeature, v), '无 (不启用)')}</td>
                                                    <td>{renderModelSelect(`${row.name} 备用模型`, fb.fallbackProviderId || '', fb.fallbackModel || '', v => patchFeature(row.key, { fallbackModel: v }))}</td>
                                                </>
                                            ) : (
                                                <>
                                                    <td className="ai-none">—</td>
                                                    <td className="ai-none">—</td>
                                                </>
                                            )}
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                    <p className="ai-note">备用服务商用于故障转移：主用服务商不可用时自动切换。</p>
                </section>
            )}

            {tab === 'providers' && (
                <section role="tabpanel" aria-label="服务商">
                    <div className="ai-section-bar">
                        <span className="ai-section-title"><Server size={15} />服务商</span>
                        {!isReadOnly && (
                            <div className="ai-quick-add">
                                <span>添加:</span>
                                <button type="button" onClick={() => handleAddProvider('openai')}>OpenAI</button>
                                <button type="button" onClick={() => handleAddProvider('deepseek')}>DeepSeek</button>
                                <button type="button" className="sp-btn" onClick={() => handleAddProvider('custom')} title="添加服务商">
                                    <Plus size={14} />添加服务商
                                </button>
                            </div>
                        )}
                    </div>

                    {providers.length === 0 ? (
                        <div className="sp-empty">
                            <p>暂无活动引擎</p>
                            <button type="button" onClick={() => handleAddProvider('deepseek')} className="ai-link">快速添加 DeepSeek</button>
                        </div>
                    ) : (
                        <ul className="sp-rows">
                            {providers.map(p => {
                                const testRes = testResults[p.id];
                                return (
                                    <li key={p.id} className="sp-row ai-provider-row">
                                        <div className="sp-row-main">
                                            <div className="sp-row-title">{p.name}</div>
                                            <div className="sp-row-sub">{p.type === 'openai' ? 'OpenAI 接口' : p.type === 'deepseek' ? 'DeepSeek 接口' : '自定义接口'} · {p.models.length} 个模型</div>
                                        </div>
                                        <div className="ai-provider-url sp-mono" title={p.baseUrl}>{p.baseUrl}</div>
                                        <div className="ai-provider-models" title={p.models.join(', ')}>{p.models.join(' · ')}</div>
                                        <div className="ai-provider-state">
                                            <StatusDot tone={p.isActive ? 'ok' : 'off'}>{p.isActive ? '已启用' : '未启用'}</StatusDot>
                                            {testRes && (
                                                <span className={`ai-test-result ${testRes.success ? 'ok' : 'err'}`}>
                                                    {testRes.success ? `延迟: ${testRes.message.split('(')[1]}`.replace(')', '') : '连接失败'}
                                                </span>
                                            )}
                                        </div>
                                        <div className="sp-row-actions">
                                            <button type="button" className="sp-btn is-ghost" onClick={() => handleTestProvider(p)} disabled={testingProvider === p.id || isReadOnly}>
                                                <Zap size={13} /> 测试
                                            </button>
                                            {!isReadOnly && (
                                                <>
                                                    <button type="button" className="sp-btn is-ghost" onClick={() => handleEditProvider(p)}>
                                                        <Edit2 size={13} /> 编辑
                                                    </button>
                                                    <button type="button" className="sp-icon-btn is-danger" title="删除" aria-label={`删除 ${p.name}`} onClick={() => handleDeleteProvider(p.id)}>
                                                        <Trash2 size={14} />
                                                    </button>
                                                </>
                                            )}
                                        </div>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </section>
            )}

            {tab === 'logs' && (
                <section role="tabpanel" aria-label="垃圾过滤记录">
                    <div className="ai-section-bar">
                        <span className="ai-section-title"><ShieldAlert size={15} />邮件过滤监控<span className="ai-live"><i />实时</span></span>
                        <div className="ai-run">
                            {analysisProgress.status === 'running' && analysisProgress.total > 0 && (
                                <div className="ai-progress">
                                    <span className="dp-num">{analysisProgress.current} / {analysisProgress.total}</span>
                                    <div className="ai-progress-bar">
                                        <div
                                            className="ai-progress-fill"
                                            style={{ width: `${(analysisProgress.current / analysisProgress.total) * 100}%` }}
                                        />
                                    </div>
                                </div>
                            )}
                            <button
                                type="button"
                                className="sp-btn"
                                onClick={handleRunSpamFilter}
                                disabled={runningSpamFilter || isReadOnly}
                            >
                                {analysisProgress.status === 'running' ? (
                                    <>
                                        <span className="ai-spinner" />
                                        分析中...
                                    </>
                                ) : analysisProgress.status === 'complete' ? (
                                    <><CheckCheck size={14} />完成 {analysisProgress.analyzed} 封</>
                                ) : analysisProgress.status === 'no_pending' ? (
                                    <><Check size={14} />无待分析邮件</>
                                ) : (
                                    <><Search size={14} />立即分析</>
                                )}
                            </button>
                        </div>
                    </div>

                    {logsLoading && spamLogs.length === 0 ? (
                        <div className="sp-empty ai-loading">
                            <span className="ai-spinner" />
                            <span>加载过滤记录...</span>
                        </div>
                    ) : spamLogs.length === 0 ? (
                        <div className="sp-empty">
                            <ShieldAlert size={28} />
                            <p>暂无过滤记录</p>
                            <span>邮件同步后将自动进行垃圾邮件分析</span>
                        </div>
                    ) : (
                        <>
                            <div className="ai-table-wrap">
                                <table className="dp-table ai-log-table">
                                    <thead>
                                        <tr>
                                            <th>主题</th>
                                            <th>发件人</th>
                                            <th>时间</th>
                                            <th>结果</th>
                                            <th className="is-num">置信度</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {paginatedLogs.map(log => (
                                            <tr key={log.id}>
                                                <td className="ai-log-subject" title={log.subject}>{log.subject}</td>
                                                <td>
                                                    <span className="ai-log-sender">
                                                        <span title={log.sender}>{log.sender}</span>
                                                        <button
                                                            type="button"
                                                            className="sp-icon-btn"
                                                            title="复制邮箱"
                                                            aria-label="复制邮箱"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                handleCopyEmail(log.sender);
                                                            }}
                                                        >
                                                            {copiedEmail === log.sender ? <CheckCheck size={13} /> : <Copy size={13} />}
                                                        </button>
                                                    </span>
                                                </td>
                                                <td className="ai-nowrap">{log.date} {log.time}</td>
                                                <td>
                                                    <StatusDot tone={SPAM_LOG_TONE[log.action] ?? 'off'}>{log.action}</StatusDot>
                                                </td>
                                                <td className="is-num">{(log.confidence * 100).toFixed(0)}%</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>

                            {totalPages > 1 && (
                                <div className="ai-pagination">
                                    <button type="button" className="sp-btn is-ghost" disabled={logsLoading || currentPage === 1} onClick={() => void loadSpamLogs(1)}>首页</button>
                                    <button type="button" className="sp-btn" disabled={logsLoading || currentPage === 1} onClick={() => void loadSpamLogs(currentPage - 1)}>上一页</button>
                                    <span className="dp-num">第 {currentPage} / {totalPages} 页</span>
                                    <button type="button" className="sp-btn" disabled={logsLoading || currentPage >= totalPages} onClick={() => void loadSpamLogs(currentPage + 1)}>下一页</button>
                                    <button type="button" className="sp-btn is-ghost" disabled={logsLoading || currentPage >= totalPages} onClick={() => void loadSpamLogs(totalPages)}>末页</button>
                                </div>
                            )}

                            <div className="ai-total">
                                共 {totalRecords} 条记录
                                {stuckCount > 0 && <span className="ai-stuck"> · {stuckCount} 封分析连续失败已暂停 6 小时</span>}
                            </div>
                        </>
                    )}
                </section>
            )}

            {showAddModal && editingProvider && (
                <SideSheet
                    title={editingProvider.id.length > 5 ? '编辑服务商' : '添加服务商'}
                    meta="配置 OpenAI 兼容接口与可用模型"
                    onClose={() => setShowAddModal(false)}
                    footer={
                        <>
                            <button type="button" className="sp-btn" onClick={() => setShowAddModal(false)}>取消</button>
                            <button type="button" className="sp-btn is-primary" onClick={handleSaveProvider}>确认保存</button>
                        </>
                    }
                >
                    <FieldGroup title="连接">
                        <Field label="服务商名称" wide>
                            <input
                                className="sp-input"
                                type="text"
                                value={editingProvider.name}
                                onChange={e => setEditingProvider({ ...editingProvider, name: e.target.value })}
                            />
                        </Field>
                        <Field label="API 地址 (Base URL)" wide>
                            <input
                                className="sp-input"
                                type="text"
                                value={editingProvider.baseUrl}
                                onChange={e => setEditingProvider({ ...editingProvider, baseUrl: e.target.value })}
                            />
                        </Field>
                        <Field label="API Key (密钥)" wide>
                            <input
                                className="sp-input"
                                type="password"
                                value={editingProvider.apiKey}
                                onChange={e => setEditingProvider({ ...editingProvider, apiKey: e.target.value })}
                            />
                        </Field>
                    </FieldGroup>

                    <section className="sp-group ai-models">
                        <header className="sp-group-head">
                            <h4>可用模型</h4>
                            <button
                                type="button"
                                className="sp-btn"
                                onClick={fetchProviderModels}
                                disabled={providerModelsLoading}
                            >
                                {providerModelsLoading ? '获取中...' : '获取模型'}
                            </button>
                        </header>
                        <div className={`ai-model-hint ${providerModelsError ? 'error' : ''}`}>
                            {providerModelsError
                                ? providerModelsError
                                : availableProviderModels.length > 0
                                    ? `已获取 ${availableProviderModels.length} 个模型，已选择 ${editingProvider.models.length} 个`
                                    : '填写 Base URL 和 API Key 后将自动获取模型列表'}
                        </div>

                        {availableProviderModels.length > 0 ? (
                            <>
                                <div className="ai-model-actions">
                                    <button
                                        type="button"
                                        className="sp-btn is-ghost"
                                        onClick={() => setEditingProvider({ ...editingProvider, models: availableProviderModels })}
                                    >
                                        全选
                                    </button>
                                    <button
                                        type="button"
                                        className="sp-btn is-ghost"
                                        onClick={() => setEditingProvider({ ...editingProvider, models: [] })}
                                    >
                                        清空
                                    </button>
                                </div>
                                <div className="ai-model-list" role="listbox" aria-label="可用模型" aria-multiselectable="true">
                                    {availableProviderModels.map(m => {
                                        const selected = editingProvider.models.includes(m);
                                        return (
                                            <button
                                                key={m}
                                                type="button"
                                                className={`ai-model-option ${selected ? 'selected' : ''}`}
                                                role="option"
                                                aria-selected={selected}
                                                onClick={() => {
                                                    const nextModels = selected
                                                        ? editingProvider.models.filter(model => model !== m)
                                                        : [...editingProvider.models, m];
                                                    setEditingProvider({ ...editingProvider, models: nextModels });
                                                }}
                                            >
                                                <span className="ai-model-name" title={m}>{m}</span>
                                                {selected && <Check size={14} />}
                                            </button>
                                        );
                                    })}
                                </div>
                            </>
                        ) : (
                            <div className="sp-empty">
                                <Zap size={18} />
                                <p>暂无模型列表</p>
                            </div>
                        )}
                    </section>
                </SideSheet>
            )}
        </div>
    );
}
