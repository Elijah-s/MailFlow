import { useState, useEffect, useRef } from 'react';
import { Save, Plus, Trash2, Edit2, Globe, Sparkles, ShieldAlert, Zap, Activity, Server, Copy, CheckCheck, ChevronDown, Check } from 'lucide-react';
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
    autoReplyV3: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    draftReply: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
    threadSummary: { providerId: string; model: string; fallbackProviderId?: string; fallbackModel?: string };
}

// Spam log item type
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
    folder: string;
}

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
    autoReplyV3: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    draftReply: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    threadSummary: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
};

type RoutableFeature = 'translation' | 'polish' | 'analysis' | 'spamFilter' | 'autoReplyV3' | 'draftReply' | 'threadSummary';

function normalizeFeatureAssignment(value?: Partial<FeatureAssignment>): FeatureAssignment {
    const autoReplyV3Value: Partial<FeatureAssignment['autoReplyV3']> = value?.autoReplyV3 || {};
    const legacyDraftReplyValue: Partial<FeatureAssignment['draftReply']> = value?.draftReply || {};
    const autoReplyV3Fallback = (!autoReplyV3Value.providerId && !autoReplyV3Value.model)
        ? legacyDraftReplyValue
        : {};
    return {
        translation: { ...DEFAULT_FEATURE_ASSIGNMENT.translation, ...(value?.translation || {}) },
        polish: { ...DEFAULT_FEATURE_ASSIGNMENT.polish, ...(value?.polish || {}) },
        analysis: { ...DEFAULT_FEATURE_ASSIGNMENT.analysis, ...(value?.analysis || {}) },
        spamFilter: { ...DEFAULT_FEATURE_ASSIGNMENT.spamFilter, ...(value?.spamFilter || {}) },
        autoReplyV3: { ...DEFAULT_FEATURE_ASSIGNMENT.autoReplyV3, ...autoReplyV3Fallback, ...autoReplyV3Value },
        draftReply: { ...DEFAULT_FEATURE_ASSIGNMENT.draftReply, ...(value?.draftReply || {}) },
        threadSummary: { ...DEFAULT_FEATURE_ASSIGNMENT.threadSummary, ...(value?.threadSummary || {}) },
    };
}

interface AIConfigProps {
    readOnly?: boolean;
}

export default function AIConfig({ readOnly = false }: AIConfigProps) {
    const [providers, setProviders] = useState<AIProvider[]>([]);;
    const [editingProvider, setEditingProvider] = useState<AIProvider | null>(null);
    const [showAddModal, setShowAddModal] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
    const [targetLanguage, setTargetLanguage] = useState('zh-CN');
    const [featureAssignment, setFeatureAssignment] = useState<FeatureAssignment>(DEFAULT_FEATURE_ASSIGNMENT);

    // Permission state
    const [canManage, setCanManage] = useState(false);
    const isReadOnly = readOnly || !canManage;

    useEffect(() => {
        // Fetch user permissions
        const fetchPermissions = async () => {
            try {
                const token = localStorage.getItem('token');
                // We can cache this or fetch from user profile if available,
                // but checking /api/users/me or similar would be better.
                // For now, let's assume if we can hit POST /ai-config it works,
                // but UI needs to know.
                // Let's rely on the Users API or decoding the token if it contained permissions (it doesn't).
                // Actually, let's use a new endpoint or the existing /users check?
                // The client.ts update added permissions to UsersResponse.
                // Let's just fetch current user info or assume passed props?
                // The component prop `readOnly` is passed from parent.
                // Let's check `client.getUsers()`? bit heavy.
                // Let's try to verify if we have manage permission by checking local storage user role?
                // No, roles overlap.

                // Let's simply check if we can POST /ai-config (HEAD or OPTIONS?)
                // Or better, let's use the user object from localStorage and the known rules for now,
                // UNTIL we have a dedicated /me/permissions endpoint.
                // Wait, I updated /api/users to return permissions, but that lists ALL users.

                // Correction: `permissions` object in `UsersResponse` is for the *current user* request.
                // So calling `client.getUsers()` gives us `permissions` for "me".
                const res = await fetch('/api/users', {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (res.ok) {
                    const data = await res.json();
                    if (data.permissions?.canManageAIConfig) {
                        setCanManage(true);
                    } else {
                        setCanManage(false);
                    }
                }
            } catch (e) {
                console.error("Failed to check permissions", e);
                setCanManage(false);
            }
        };
        fetchPermissions();
    }, []);

    const [testingProvider, setTestingProvider] = useState<string | null>(null);
    const [testResults, setTestResults] = useState<Record<string, { success: boolean; message: string; responseTime?: number }>>({});
    const [providerModelsLoading, setProviderModelsLoading] = useState(false);
    const [providerModelsError, setProviderModelsError] = useState<string | null>(null);
    const [availableProviderModels, setAvailableProviderModels] = useState<string[]>([]);
    const fetchModelsDebounceRef = useRef<number | null>(null);

    // Spam logs state (real data from API) with pagination
    const [spamLogs, setSpamLogs] = useState<SpamLogItem[]>([]);
    const [logsLoading, setLogsLoading] = useState(true);
    const [totalRecords, setTotalRecords] = useState(0);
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

    // Dropdown open states for custom selects
    const [openDropdown, setOpenDropdown] = useState<string | null>(null);
    const dropdownRefs = useRef<Record<string, HTMLDivElement | null>>({});

    const LOGS_PER_PAGE = 15;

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
    const loadSpamLogs = async () => {
        try {
            setLogsLoading(true);
            const token = localStorage.getItem('token');
            const response = await fetch('/api/ai/spam-logs?limit=500', {
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });
            if (response.ok) {
                const data = await response.json();
                setSpamLogs(data.logs || []);
                setTotalRecords(data.stats?.total || data.logs?.length || 0);
            }
        } catch (error) {
            console.error('Failed to load spam logs:', error);
        } finally {
            setLogsLoading(false);
        }
    };

    // Pagination helpers
    const totalPages = Math.ceil(spamLogs.length / LOGS_PER_PAGE);
    const paginatedLogs = spamLogs.slice((currentPage - 1) * LOGS_PER_PAGE, currentPage * LOGS_PER_PAGE);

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
            setTimeout(() => setCopiedEmail(null), 2000);
        } catch (err) {
            console.error('Failed to copy email:', err);
        }
    };

    // Click outside handler for custom dropdowns
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (openDropdown) {
                const ref = dropdownRefs.current[openDropdown];
                if (ref && !ref.contains(event.target as Node)) {
                    setOpenDropdown(null);
                }
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [openDropdown]);

    // Toggle dropdown helper
    const toggleDropdown = (key: string) => {
        setOpenDropdown(openDropdown === key ? null : key);
    };

    // Select option and close dropdown
    const selectOption = (value: string, handler: (v: string) => void) => {
        handler(value);
        setOpenDropdown(null);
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
                setTargetLanguage(data.targetLanguage || 'zh-CN');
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
            setSaveStatus('success');
            setTimeout(() => setSaveStatus('idle'), 3000);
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

    const renderPrimaryFeatureFields = (feature: 'autoReplyV3' | 'threadSummary') => (
        <div className="fc-body">
            <div className="fc-field provider-field">
                <label>服务商</label>
                <select
                    className="kb-input"
                    value={featureAssignment[feature].providerId}
                    disabled={isReadOnly}
                    onChange={e => handleFeatureProviderChange(feature, e.target.value)}
                >
                    <option value="">选择服务商...</option>
                    {providers.map(p => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                </select>
            </div>
            <div className="fc-field model-field">
                <label>模型</label>
                <select
                    className="kb-input"
                    value={featureAssignment[feature].model}
                    disabled={!featureAssignment[feature].providerId || isReadOnly}
                    onChange={e => handleFeatureModelChange(feature, e.target.value)}
                >
                    <option value="">选择模型...</option>
                    {getProviderModels(featureAssignment[feature].providerId).map(m => (
                        <option key={m} value={m}>{m}</option>
                    ))}
                </select>
            </div>
        </div>
    );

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
            setTimeout(() => setTestResults(prev => { const u = { ...prev }; delete u[provider.id]; return u; }), 5000);
        }
    };

    return (
        <div className="ai-config-container-v3">
            {/* Header Area */}
            <div className="ai-header-v3">
                <div className="header-left">
                    <h1 className="page-title">AI 控制中心</h1>
                    <span className="page-subtitle">智能服务编排与监控</span>
                </div>

                <div className="header-right">
                    <div className="global-setting-item">
                        <Globe size={14} />
                        <span className="label">目标语言:</span>
                        <select
                            value={targetLanguage}
                            disabled={isReadOnly}
                            onChange={e => setTargetLanguage(e.target.value)}
                            className="header-select"
                        >
                            <option value="zh-CN">简体中文</option>
                            <option value="zh-TW">繁体中文</option>
                            <option value="en">English</option>
                            <option value="ja">日本語</option>
                        </select>
                    </div>

                    {!isReadOnly && (
                        <button
                            className={`save-btn-v3 ${saveStatus}`}
                            onClick={handleSave}
                            disabled={saving || saveStatus === 'success'}
                        >
                            {saving ? (
                                <div className="spinner-sm" />
                            ) : saveStatus === 'success' ? (
                                <Check size={16} />
                            ) : (
                                <Save size={16} />
                            )}
                            <span>
                                {saving ? '保存中...' : saveStatus === 'success' ? '已保存' : '保存配置'}
                            </span>
                        </button>
                    )}
                </div>
            </div>

            <div className="ai-columns-layout">
                {/* COLUMN 1: Sidebar (Providers) */}
                <div className="col-panel col-sidebar">
                    <div className="col-header">
                        <div className="col-title">
                            <Server size={18} className="text-secondary" />
                            <span>服务商</span>
                        </div>
                        {!isReadOnly && (
                            <button className="icon-btn add-provider-btn" onClick={() => handleAddProvider('custom')} title="添加服务商">
                                <Plus size={16} />
                            </button>
                        )}
                    </div>

                    <div className="col-content">
                        {providers.length === 0 ? (
                            <div className="empty-placeholder">
                                <p>暂无活动引擎</p>
                                <button onClick={() => handleAddProvider('deepseek')} className="link-btn">快速添加 DeepSeek</button>
                            </div>
                        ) : (
                            <div className="provider-cards-v3">
                                {providers.map(p => {
                                    const testRes = testResults[p.id];
                                    return (
                                        <div key={p.id} className="provider-card-v3">
                                            <div className="pc-main">
                                                <div className="pc-icon">{p.name[0]}</div>
                                                <div className="pc-info">
                                                    <div className="pc-name">{p.name}</div>
                                                    <div className="pc-meta">{p.models.length} 个模型</div>
                                                </div>
                                                <div className="pc-status-dot connected"></div>
                                            </div>
                                            <div className="pc-hover-actions">
                                                <button onClick={() => handleTestProvider(p)} disabled={testingProvider === p.id || isReadOnly}>
                                                    <Zap size={12} /> 测试
                                                </button>
                                                {!isReadOnly && (
                                                    <>
                                                        <button onClick={() => handleEditProvider(p)}>
                                                            <Edit2 size={12} /> 编辑
                                                        </button>
                                                        <button className="danger" onClick={() => handleDeleteProvider(p.id)}>
                                                            <Trash2 size={12} />
                                                        </button>
                                                    </>
                                                )}
                                            </div>
                                            {testRes && (
                                                <div className={`pc-test-result ${testRes.success ? 'ok' : 'err'}`}>
                                                    {testRes.success ? `延迟: ${testRes.message.split('(')[1]}`.replace(')', '') : '连接失败'}
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                        {!isReadOnly && (
                            <div className="quick-add-row">
                                <span>添加:</span>
                                <button onClick={() => handleAddProvider('openai')}>OpenAI</button>
                                <button onClick={() => handleAddProvider('deepseek')}>DeepSeek</button>
                            </div>
                        )}
                    </div>
                </div>

                {/* COLUMN 2: Features (Routing Layer) */}
                <div className="col-panel col-features">
                    <div className="col-header">
                        <div className="col-title">
                            <Activity size={16} className="text-secondary" />
                            <span>功能分配</span>
                        </div>
                    </div>

                    <div className="col-content">
                        <div className="feature-card-v3">
                            <div className="fc-header">
                                <Globe className="fc-icon t" size={18} />
                                <div className="fc-titles">
                                    <h3>翻译功能</h3>
                                    <p>邮件正文多语言翻译</p>
                                </div>
                            </div>
                            <div className="fc-body">
                                <div className="fc-field provider-field">
                                    <label>服务商</label>
                                    <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['trans-provider'] = el; }}>
                                        <button
                                            className={`custom-select-trigger ${featureAssignment.translation.providerId ? 'active' : ''}`}
                                            onClick={() => toggleDropdown('trans-provider')}
                                            disabled={isReadOnly}
                                        >
                                            <Server size={14} />
                                            <span className="custom-select-label">
                                                {providers.find(p => p.id === featureAssignment.translation.providerId)?.name || '选择服务商...'}
                                            </span>
                                            <ChevronDown size={14} className={`chevron ${openDropdown === 'trans-provider' ? 'rotated' : ''}`} />
                                        </button>
                                        {openDropdown === 'trans-provider' && (
                                            <div className="custom-dropdown-menu">
                                                <div className="custom-dropdown-header">选择服务商</div>
                                                <div className="custom-dropdown-list">
                                                    {providers.map(p => (
                                                        <button
                                                            key={p.id}
                                                            className={`custom-dropdown-item ${featureAssignment.translation.providerId === p.id ? 'selected' : ''}`}
                                                            onClick={() => selectOption(p.id, (v: string) => handleFeatureProviderChange('translation', v))}
                                                        >
                                                            <Server size={14} style={{ color: 'var(--accent-gold)' }} />
                                                            <span>{p.name}</span>
                                                            {featureAssignment.translation.providerId === p.id && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                                <div className="fc-field model-field">
                                    <label>模型</label>
                                    <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['trans-model'] = el; }}>
                                        <button
                                            className={`custom-select-trigger ${featureAssignment.translation.model ? 'active' : ''}`}
                                            onClick={() => featureAssignment.translation.providerId && toggleDropdown('trans-model')}
                                            disabled={!featureAssignment.translation.providerId || isReadOnly}
                                        >
                                            <Zap size={14} />
                                            <span className="custom-select-label">
                                                <span title={featureAssignment.translation.model || ''}>
                                                    {featureAssignment.translation.model || '选择模型...'}
                                                </span>
                                            </span>
                                            <ChevronDown size={14} className={`chevron ${openDropdown === 'trans-model' ? 'rotated' : ''}`} />
                                        </button>
                                        {openDropdown === 'trans-model' && (
                                            <div className="custom-dropdown-menu">
                                                <div className="custom-dropdown-header">选择模型</div>
                                                <div className="custom-dropdown-list">
                                                    {getProviderModels(featureAssignment.translation.providerId).map(m => (
                                                        <button
                                                            key={m}
                                                            className={`custom-dropdown-item ${featureAssignment.translation.model === m ? 'selected' : ''}`}
                                                            onClick={() => selectOption(m, (v: string) => handleFeatureModelChange('translation', v))}
                                                        >
                                                            <Zap size={14} style={{ color: 'var(--accent-gold)' }} />
                                                            <span title={m}>{m}</span>
                                                            {featureAssignment.translation.model === m && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>


                            {/* Fallback Configuration */}
                            <div style={{ marginTop: '8px', borderTop: '1px dashed var(--border-subtle)', paddingTop: '8px' }}>
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <Activity size={12} />
                                    <span>故障转移 (备用服务商)</span>
                                </div>
                                <div className="fc-body">
                                    <div className="fc-field provider-field">
                                        <label>备用服务商</label>
                                        <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['trans-fb-provider'] = el; }}>
                                            <button
                                                className={`custom-select-trigger ${featureAssignment.translation.fallbackProviderId ? 'active' : ''}`}
                                                onClick={() => toggleDropdown('trans-fb-provider')}
                                                disabled={isReadOnly}
                                            >
                                                <Server size={14} />
                                                <span className="custom-select-label">
                                                    {providers.find(p => p.id === featureAssignment.translation.fallbackProviderId)?.name || '无 (不启用)'}
                                                </span>
                                                <ChevronDown size={14} className={`chevron ${openDropdown === 'trans-fb-provider' ? 'rotated' : ''}`} />
                                            </button>
                                            {openDropdown === 'trans-fb-provider' && (
                                                <div className="custom-dropdown-menu">
                                                    <div className="custom-dropdown-header">选择备用服务商</div>
                                                    <div className="custom-dropdown-list">
                                                        <button
                                                            className={`custom-dropdown-item ${!featureAssignment.translation.fallbackProviderId ? 'selected' : ''}`}
                                                            onClick={() => selectOption('', () => {
                                                                setFeatureAssignment(prev => ({
                                                                    ...prev,
                                                                    translation: { ...prev.translation, fallbackProviderId: '', fallbackModel: '' }
                                                                }));
                                                            })}
                                                        >
                                                            <span>无 (不启用)</span>
                                                            {!featureAssignment.translation.fallbackProviderId && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                        {providers
                                                            .map(p => (
                                                                <button
                                                                    key={p.id}
                                                                    className={`custom-dropdown-item ${featureAssignment.translation.fallbackProviderId === p.id ? 'selected' : ''}`}
                                                                    onClick={() => selectOption(p.id, (v: string) => {
                                                                        setFeatureAssignment(prev => ({
                                                                            ...prev,
                                                                            translation: { ...prev.translation, fallbackProviderId: v, fallbackModel: p.models?.[0] || '' }
                                                                        }));
                                                                    })}
                                                                >
                                                                    <Server size={14} style={{ color: 'var(--accent-gold)' }} />
                                                                    <span>{p.name}</span>
                                                                    {featureAssignment.translation.fallbackProviderId === p.id && <Check size={14} className="custom-check-icon" />}
                                                                </button>
                                                            ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                    <div className="fc-field model-field">
                                        <label>备用模型</label>
                                        <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['trans-fb-model'] = el; }}>
                                            <button
                                                className={`custom-select-trigger ${featureAssignment.translation.fallbackModel ? 'active' : ''}`}
                                                onClick={() => featureAssignment.translation.fallbackProviderId && toggleDropdown('trans-fb-model')}
                                                disabled={!featureAssignment.translation.fallbackProviderId || isReadOnly}
                                            >
                                                <Zap size={14} />
                                                <span className="custom-select-label">
                                                    <span title={featureAssignment.translation.fallbackModel || ''}>
                                                        {featureAssignment.translation.fallbackModel || '选择模型...'}
                                                    </span>
                                                </span>
                                                <ChevronDown size={14} className={`chevron ${openDropdown === 'trans-fb-model' ? 'rotated' : ''}`} />
                                            </button>
                                            {openDropdown === 'trans-fb-model' && (
                                                <div className="custom-dropdown-menu">
                                                    <div className="custom-dropdown-header">选择模型</div>
                                                    <div className="custom-dropdown-list">
                                                        {getProviderModels(featureAssignment.translation.fallbackProviderId || '').map(m => (
                                                            <button
                                                                key={m}
                                                                className={`custom-dropdown-item ${featureAssignment.translation.fallbackModel === m ? 'selected' : ''}`}
                                                                onClick={() => selectOption(m, (v: string) => {
                                                                    setFeatureAssignment(prev => ({
                                                                        ...prev,
                                                                        translation: { ...prev.translation, fallbackModel: v }
                                                                    }));
                                                                })}
                                                            >
                                                                <Zap size={14} style={{ color: 'var(--accent-gold)' }} />
                                                                <span title={m}>{m}</span>
                                                                {featureAssignment.translation.fallbackModel === m && <Check size={14} className="custom-check-icon" />}
                                                            </button>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="feature-card-v3">
                            <div className="fc-header">
                                <Sparkles className="fc-icon p" size={18} />
                                <div className="fc-titles">
                                    <h3>智能润色</h3>
                                    <p>回复草稿优化润色</p>
                                </div>
                            </div>
                            <div className="fc-body">
                                <div className="fc-field provider-field">
                                    <label>服务商</label>
                                    <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['polish-provider'] = el; }}>
                                        <button
                                            className={`custom-select-trigger ${featureAssignment.polish.providerId ? 'active' : ''}`}
                                            onClick={() => toggleDropdown('polish-provider')}
                                            disabled={isReadOnly}
                                        >
                                            <Server size={14} />
                                            <span className="custom-select-label">
                                                {providers.find(p => p.id === featureAssignment.polish.providerId)?.name || '选择服务商...'}
                                            </span>
                                            <ChevronDown size={14} className={`chevron ${openDropdown === 'polish-provider' ? 'rotated' : ''}`} />
                                        </button>
                                        {openDropdown === 'polish-provider' && (
                                            <div className="custom-dropdown-menu">
                                                <div className="custom-dropdown-header">选择服务商</div>
                                                <div className="custom-dropdown-list">
                                                    {providers.map(p => (
                                                        <button
                                                            key={p.id}
                                                            className={`custom-dropdown-item ${featureAssignment.polish.providerId === p.id ? 'selected' : ''}`}
                                                            onClick={() => selectOption(p.id, (v: string) => handleFeatureProviderChange('polish', v))}
                                                        >
                                                            <Server size={14} style={{ color: 'var(--accent-gold)' }} />
                                                            <span>{p.name}</span>
                                                            {featureAssignment.polish.providerId === p.id && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                                <div className="fc-field model-field">
                                    <label>模型</label>
                                    <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['polish-model'] = el; }}>
                                        <button
                                            className={`custom-select-trigger ${featureAssignment.polish.model ? 'active' : ''}`}
                                            onClick={() => featureAssignment.polish.providerId && toggleDropdown('polish-model')}
                                            disabled={!featureAssignment.polish.providerId || isReadOnly}
                                        >
                                            <Zap size={14} />
                                            <span className="custom-select-label">
                                                <span title={featureAssignment.polish.model || ''}>
                                                    {featureAssignment.polish.model || '选择模型...'}
                                                </span>
                                            </span>
                                            <ChevronDown size={14} className={`chevron ${openDropdown === 'polish-model' ? 'rotated' : ''}`} />
                                        </button>
                                        {openDropdown === 'polish-model' && (
                                            <div className="custom-dropdown-menu">
                                                <div className="custom-dropdown-header">选择模型</div>
                                                <div className="custom-dropdown-list">
                                                    {getProviderModels(featureAssignment.polish.providerId).map(m => (
                                                        <button
                                                            key={m}
                                                            className={`custom-dropdown-item ${featureAssignment.polish.model === m ? 'selected' : ''}`}
                                                            onClick={() => selectOption(m, (v: string) => handleFeatureModelChange('polish', v))}
                                                        >
                                                            <Zap size={14} style={{ color: 'var(--accent-gold)' }} />
                                                            <span title={m}>{m}</span>
                                                            {featureAssignment.polish.model === m && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Fallback Configuration */}
                            <div style={{ marginTop: '4px', borderTop: '1px dashed var(--border-subtle)', paddingTop: '4px' }}>
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <Activity size={12} />
                                    <span>故障转移 (备用服务商)</span>
                                </div>
                                <div className="fc-body">
                                    <div className="fc-field provider-field">
                                        <label>备用服务商</label>
                                        <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['polish-fb-provider'] = el; }}>
                                            <button
                                                className={`custom-select-trigger ${featureAssignment.polish.fallbackProviderId ? 'active' : ''}`}
                                                onClick={() => toggleDropdown('polish-fb-provider')}
                                                disabled={isReadOnly}
                                            >
                                                <Server size={14} />
                                                <span className="custom-select-label">
                                                    {providers.find(p => p.id === featureAssignment.polish.fallbackProviderId)?.name || '无 (不启用)'}
                                                </span>
                                                <ChevronDown size={14} className={`chevron ${openDropdown === 'polish-fb-provider' ? 'rotated' : ''}`} />
                                            </button>
                                            {openDropdown === 'polish-fb-provider' && (
                                                <div className="custom-dropdown-menu">
                                                    <div className="custom-dropdown-header">选择备用服务商</div>
                                                    <div className="custom-dropdown-list">
                                                        <button
                                                            className={`custom-dropdown-item ${!featureAssignment.polish.fallbackProviderId ? 'selected' : ''}`}
                                                            onClick={() => selectOption('', () => {
                                                                setFeatureAssignment(prev => ({
                                                                    ...prev,
                                                                    polish: { ...prev.polish, fallbackProviderId: '', fallbackModel: '' }
                                                                }));
                                                            })}
                                                        >
                                                            <span>无 (不启用)</span>
                                                            {!featureAssignment.polish.fallbackProviderId && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                        {providers
                                                            .map(p => (
                                                                <button
                                                                    key={p.id}
                                                                    className={`custom-dropdown-item ${featureAssignment.polish.fallbackProviderId === p.id ? 'selected' : ''}`}
                                                                    onClick={() => selectOption(p.id, (v: string) => {
                                                                        setFeatureAssignment(prev => ({
                                                                            ...prev,
                                                                            polish: { ...prev.polish, fallbackProviderId: v, fallbackModel: p.models?.[0] || '' }
                                                                        }));
                                                                    })}
                                                                >
                                                                    <Server size={14} style={{ color: 'var(--accent-gold)' }} />
                                                                    <span>{p.name}</span>
                                                                    {featureAssignment.polish.fallbackProviderId === p.id && <Check size={14} className="custom-check-icon" />}
                                                                </button>
                                                            ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                    <div className="fc-field model-field">
                                        <label>备用模型</label>
                                        <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['polish-fb-model'] = el; }}>
                                            <button
                                                className={`custom-select-trigger ${featureAssignment.polish.fallbackModel ? 'active' : ''}`}
                                                onClick={() => featureAssignment.polish.fallbackProviderId && toggleDropdown('polish-fb-model')}
                                                disabled={!featureAssignment.polish.fallbackProviderId || isReadOnly}
                                            >
                                                <Zap size={14} />
                                                <span className="custom-select-label">
                                                    <span title={featureAssignment.polish.fallbackModel || ''}>
                                                        {featureAssignment.polish.fallbackModel || '选择模型...'}
                                                    </span>
                                                </span>
                                                <ChevronDown size={14} className={`chevron ${openDropdown === 'polish-fb-model' ? 'rotated' : ''}`} />
                                            </button>
                                            {openDropdown === 'polish-fb-model' && (
                                                <div className="custom-dropdown-menu">
                                                    <div className="custom-dropdown-header">选择模型</div>
                                                    <div className="custom-dropdown-list">
                                                        {getProviderModels(featureAssignment.polish.fallbackProviderId || '').map(m => (
                                                            <button
                                                                key={m}
                                                                className={`custom-dropdown-item ${featureAssignment.polish.fallbackModel === m ? 'selected' : ''}`}
                                                                onClick={() => selectOption(m, (v: string) => {
                                                                    setFeatureAssignment(prev => ({
                                                                        ...prev,
                                                                        polish: { ...prev.polish, fallbackModel: v }
                                                                    }));
                                                                })}
                                                            >
                                                                <Zap size={14} style={{ color: 'var(--accent-gold)' }} />
                                                                <span title={m}>{m}</span>
                                                                {featureAssignment.polish.fallbackModel === m && <Check size={14} className="custom-check-icon" />}
                                                            </button>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="feature-card-v3">
                            <div className="fc-header">
                                <Sparkles className="fc-icon p" size={18} />
                                <div className="fc-titles">
                                    <h3>AutoReply v3 决策模型</h3>
                                    <p>分类、规则匹配与审批任务生成，不自动发送</p>
                                </div>
                            </div>
                            {renderPrimaryFeatureFields('autoReplyV3')}
                        </div>

                        <div className="feature-card-v3">
                            <div className="fc-header">
                                <Activity className="fc-icon t" size={18} />
                                <div className="fc-titles">
                                    <h3>线程摘要</h3>
                                    <p>往来记录历史摘要；留空时沿用翻译功能配置</p>
                                </div>
                            </div>
                            {renderPrimaryFeatureFields('threadSummary')}
                        </div>

                        <div className="feature-card-v3">
                            <div className="fc-header">
                                <ShieldAlert className="fc-icon s" size={18} />
                                <div className="fc-titles">
                                    <h3>垃圾过滤</h3>
                                    <p>智能识别拦截垃圾邮件</p>
                                </div>
                            </div>
                            <div className="fc-body">
                                <div className="fc-field provider-field">
                                    <label>服务商</label>
                                    <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['spam-provider'] = el; }}>
                                        <button
                                            className={`custom-select-trigger ${featureAssignment.spamFilter?.providerId ? 'active' : ''}`}
                                            onClick={() => toggleDropdown('spam-provider')}
                                            disabled={isReadOnly}
                                        >
                                            <Server size={14} />
                                            <span className="custom-select-label">
                                                {providers.find(p => p.id === featureAssignment.spamFilter?.providerId)?.name || '选择服务商...'}
                                            </span>
                                            <ChevronDown size={14} className={`chevron ${openDropdown === 'spam-provider' ? 'rotated' : ''}`} />
                                        </button>
                                        {openDropdown === 'spam-provider' && (
                                            <div className="custom-dropdown-menu">
                                                <div className="custom-dropdown-header">选择服务商</div>
                                                <div className="custom-dropdown-list">
                                                    {providers.map(p => (
                                                        <button
                                                            key={p.id}
                                                            className={`custom-dropdown-item ${featureAssignment.spamFilter?.providerId === p.id ? 'selected' : ''}`}
                                                            onClick={() => selectOption(p.id, (v: string) => handleFeatureProviderChange('spamFilter', v))}
                                                        >
                                                            <Server size={14} style={{ color: 'var(--accent-gold)' }} />
                                                            <span>{p.name}</span>
                                                            {featureAssignment.spamFilter?.providerId === p.id && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                                <div className="fc-field model-field">
                                    <label>模型</label>
                                    <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['spam-model'] = el; }}>
                                        <button
                                            className={`custom-select-trigger ${featureAssignment.spamFilter?.model ? 'active' : ''}`}
                                            onClick={() => featureAssignment.spamFilter?.providerId && toggleDropdown('spam-model')}
                                            disabled={!featureAssignment.spamFilter?.providerId || isReadOnly}
                                        >
                                            <Zap size={14} />
                                            <span className="custom-select-label">
                                                <span title={featureAssignment.spamFilter?.model || ''}>
                                                    {featureAssignment.spamFilter?.model || '选择模型...'}
                                                </span>
                                            </span>
                                            <ChevronDown size={14} className={`chevron ${openDropdown === 'spam-model' ? 'rotated' : ''}`} />
                                        </button>
                                        {openDropdown === 'spam-model' && (
                                            <div className="custom-dropdown-menu">
                                                <div className="custom-dropdown-header">选择模型</div>
                                                <div className="custom-dropdown-list">
                                                    {getProviderModels(featureAssignment.spamFilter?.providerId || '').map(m => (
                                                        <button
                                                            key={m}
                                                            className={`custom-dropdown-item ${featureAssignment.spamFilter?.model === m ? 'selected' : ''}`}
                                                            onClick={() => selectOption(m, (v: string) => handleFeatureModelChange('spamFilter', v))}
                                                        >
                                                            <Zap size={14} style={{ color: 'var(--accent-gold)' }} />
                                                            <span title={m}>{m}</span>
                                                            {featureAssignment.spamFilter?.model === m && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Fallback Configuration */}
                            <div style={{ marginTop: '4px', borderTop: '1px dashed var(--border-subtle)', paddingTop: '4px' }}>
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <Activity size={12} />
                                    <span>故障转移 (备用服务商)</span>
                                </div>
                                <div className="fc-body">
                                    <div className="fc-field provider-field">
                                        <label>备用服务商</label>
                                        <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['spam-fb-provider'] = el; }}>
                                            <button
                                                className={`custom-select-trigger ${featureAssignment.spamFilter.fallbackProviderId ? 'active' : ''}`}
                                                onClick={() => toggleDropdown('spam-fb-provider')}
                                                disabled={isReadOnly}
                                            >
                                                <Server size={14} />
                                                <span className="custom-select-label">
                                                    {providers.find(p => p.id === featureAssignment.spamFilter.fallbackProviderId)?.name || '无 (不启用)'}
                                                </span>
                                                <ChevronDown size={14} className={`chevron ${openDropdown === 'spam-fb-provider' ? 'rotated' : ''}`} />
                                            </button>
                                            {openDropdown === 'spam-fb-provider' && (
                                                <div className="custom-dropdown-menu">
                                                    <div className="custom-dropdown-header">选择备用服务商</div>
                                                    <div className="custom-dropdown-list">
                                                        <button
                                                            className={`custom-dropdown-item ${!featureAssignment.spamFilter.fallbackProviderId ? 'selected' : ''}`}
                                                            onClick={() => selectOption('', () => {
                                                                setFeatureAssignment(prev => ({
                                                                    ...prev,
                                                                    spamFilter: { ...prev.spamFilter, fallbackProviderId: '', fallbackModel: '' }
                                                                }));
                                                            })}
                                                        >
                                                            <span>无 (不启用)</span>
                                                            {!featureAssignment.spamFilter.fallbackProviderId && <Check size={14} className="custom-check-icon" />}
                                                        </button>
                                                        {providers
                                                            .map(p => (
                                                                <button
                                                                    key={p.id}
                                                                    className={`custom-dropdown-item ${featureAssignment.spamFilter.fallbackProviderId === p.id ? 'selected' : ''}`}
                                                                    onClick={() => selectOption(p.id, (v: string) => {
                                                                        setFeatureAssignment(prev => ({
                                                                            ...prev,
                                                                            spamFilter: { ...prev.spamFilter, fallbackProviderId: v, fallbackModel: p.models?.[0] || '' }
                                                                        }));
                                                                    })}
                                                                >
                                                                    <Server size={14} style={{ color: 'var(--accent-gold)' }} />
                                                                    <span>{p.name}</span>
                                                                    {featureAssignment.spamFilter.fallbackProviderId === p.id && <Check size={14} className="custom-check-icon" />}
                                                                </button>
                                                            ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                    <div className="fc-field model-field">
                                        <label>备用模型</label>
                                        <div className="custom-dropdown-container" ref={(el) => { dropdownRefs.current['spam-fb-model'] = el; }}>
                                            <button
                                                className={`custom-select-trigger ${featureAssignment.spamFilter.fallbackModel ? 'active' : ''}`}
                                                onClick={() => featureAssignment.spamFilter.fallbackProviderId && toggleDropdown('spam-fb-model')}
                                                disabled={!featureAssignment.spamFilter.fallbackProviderId || isReadOnly}
                                            >
                                                <Zap size={14} />
                                                <span className="custom-select-label">
                                                    <span title={featureAssignment.spamFilter.fallbackModel || ''}>
                                                        {featureAssignment.spamFilter.fallbackModel || '选择模型...'}
                                                    </span>
                                                </span>
                                                <ChevronDown size={14} className={`chevron ${openDropdown === 'spam-fb-model' ? 'rotated' : ''}`} />
                                            </button>
                                            {openDropdown === 'spam-fb-model' && (
                                                <div className="custom-dropdown-menu">
                                                    <div className="custom-dropdown-header">选择模型</div>
                                                    <div className="custom-dropdown-list">
                                                        {getProviderModels(featureAssignment.spamFilter.fallbackProviderId || '').map(m => (
                                                            <button
                                                                key={m}
                                                                className={`custom-dropdown-item ${featureAssignment.spamFilter.fallbackModel === m ? 'selected' : ''}`}
                                                                onClick={() => selectOption(m, (v: string) => {
                                                                    setFeatureAssignment(prev => ({
                                                                        ...prev,
                                                                        spamFilter: { ...prev.spamFilter, fallbackModel: v }
                                                                    }));
                                                                })}
                                                            >
                                                                <Zap size={14} style={{ color: 'var(--accent-gold)' }} />
                                                                <span title={m}>{m}</span>
                                                                {featureAssignment.spamFilter.fallbackModel === m && <Check size={14} className="custom-check-icon" />}
                                                            </button>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                {/* COLUMN 3: Spam Logs (Live Monitor) */}
                <div className="col-panel col-logs">
                    <div className="col-header">
                        <div className="col-title">
                            <ShieldAlert size={16} className="text-secondary" />
                            <span>邮件过滤监控</span>
                        </div>
                        <div className="col-actions">
                            {/* 进度条和数量显示 - 在按钮左侧 */}
                            {analysisProgress.status === 'running' && analysisProgress.total > 0 && (
                                <div className="analysis-progress-wrapper">
                                    <div className="analysis-progress-stats">
                                        <span className="progress-count">{analysisProgress.current}</span>
                                        <span className="progress-separator">/</span>
                                        <span className="progress-total">{analysisProgress.total}</span>
                                    </div>
                                    <div className="analysis-progress-bar">
                                        <div
                                            className="progress-fill"
                                            style={{ width: `${(analysisProgress.current / analysisProgress.total) * 100}%` }}
                                        />
                                    </div>
                                </div>
                            )}
                            <button
                                className={`btn-run-filter ${analysisProgress.status}`}
                                onClick={() => {
                                    if (runningSpamFilter) return;
                                    setRunningSpamFilter(true);
                                    setAnalysisProgress({ status: 'running', current: 0, total: 0, analyzed: 0, moved: 0 });

                                    // 从 localStorage 获取 token 并附加到 URL（EventSource 不支持自定义 header）
                                    const token = localStorage.getItem('token');
                                    const eventSource = new EventSource(`/api/ai/run-spam-filter-stream?token=${encodeURIComponent(token || '')}`);

                                    eventSource.addEventListener('start', (e) => {
                                        const data = JSON.parse(e.data);
                                        setAnalysisProgress(prev => ({ ...prev, total: data.total }));
                                    });

                                    eventSource.addEventListener('progress', (e) => {
                                        const data = JSON.parse(e.data);
                                        setAnalysisProgress(prev => ({
                                            ...prev,
                                            current: data.current,
                                            total: data.total
                                        }));
                                    });

                                    eventSource.addEventListener('complete', (e) => {
                                        const data = JSON.parse(e.data);
                                        eventSource.close();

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
                                        loadSpamLogs();
                                        setRunningSpamFilter(false);

                                        // 3秒后恢复初始状态
                                        setTimeout(() => {
                                            setAnalysisProgress({ status: 'idle', current: 0, total: 0, analyzed: 0, moved: 0 });
                                        }, 3000);
                                    });

                                    eventSource.addEventListener('error', () => {
                                        eventSource.close();
                                        setRunningSpamFilter(false);
                                        setAnalysisProgress({ status: 'idle', current: 0, total: 0, analyzed: 0, moved: 0 });
                                    });
                                }}
                                disabled={runningSpamFilter || isReadOnly}
                            >
                                {analysisProgress.status === 'running' ? (
                                    <>
                                        <span className="spinner-xs" />
                                        分析中...
                                    </>
                                ) : analysisProgress.status === 'complete' ? (
                                    <>✅ 完成 {analysisProgress.analyzed} 封</>
                                ) : analysisProgress.status === 'no_pending' ? (
                                    <>✓ 无待分析邮件</>
                                ) : (
                                    <>🔍 立即分析</>
                                )}
                            </button>
                            <div className="live-indicator">
                                <span className="pulse"></span> 实时
                            </div>
                        </div>
                    </div>

                    <div className="col-content">
                        {logsLoading ? (
                            <div className="log-loading">
                                <div className="spinner-sm" />
                                <span>加载过滤记录...</span>
                            </div>
                        ) : spamLogs.length === 0 ? (
                            <div className="log-empty">
                                <ShieldAlert size={32} />
                                <p>暂无过滤记录</p>
                                <span>邮件同步后将自动进行垃圾邮件分析</span>
                            </div>
                        ) : (
                            <>
                                <div className="log-list-compact">
                                    {paginatedLogs.map(log => (
                                        <div key={log.id} className={`log-row ${log.isSpam ? 'spam' : 'rescued'}`}>
                                            <div className="log-row-left">
                                                <span className={`log-status-dot ${log.isSpam ? 'spam' : 'rescued'}`} />
                                                <div className="log-info">
                                                    <div className="log-subject-line" title={log.subject}>{log.subject}</div>
                                                    <div className="log-meta">
                                                        <span className="log-sender">{log.sender}</span>
                                                        <button
                                                            className="btn-copy-email"
                                                            title="复制邮箱"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                handleCopyEmail(log.sender);
                                                            }}
                                                        >
                                                            {copiedEmail === log.sender ? <CheckCheck size={12} /> : <Copy size={12} />}
                                                        </button>
                                                    </div>
                                                </div>
                                            </div>
                                            <div className="log-row-right">
                                                <span className="log-datetime">{log.date} {log.time}</span>
                                                <span className={`log-action-tag ${log.isSpam ? 'spam' : 'rescued'}`}>
                                                    {log.isSpam ? '确认垃圾' : '已救回'}
                                                </span>
                                                <span className="log-confidence">{(log.confidence * 100).toFixed(0)}%</span>
                                            </div>
                                        </div>
                                    ))}
                                </div>

                                {totalPages > 1 && (
                                    <div className="log-pagination">
                                        <button
                                            className="page-btn"
                                            disabled={currentPage === 1}
                                            onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                                        >
                                            上一页
                                        </button>
                                        <span className="page-info">{currentPage} / {totalPages}</span>
                                        <button
                                            className="page-btn"
                                            disabled={currentPage === totalPages}
                                            onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                                        >
                                            下一页
                                        </button>
                                    </div>
                                )}

                                <div className="log-end-msg">
                                    共 {totalRecords} 条记录
                                </div>
                            </>
                        )}
                    </div>
                </div>
            </div>

            {/* Add/Edit Modal */}
            {
                showAddModal && editingProvider && (
                    <div className="modal-overlay" onClick={() => setShowAddModal(false)}>
                        <div className="modal-content provider-modal" onClick={e => e.stopPropagation()}>
                            <div className="modal-header provider-modal-header">
                                <div>
                                    <h3>{editingProvider.id.length > 5 ? '编辑服务商' : '添加服务商'}</h3>
                                    <p>配置 OpenAI 兼容接口与可用模型</p>
                                </div>
                            </div>
                            <div className="modal-body provider-modal-body">
                                <div className="form-group">
                                    <label>服务商名称</label>
                                    <input
                                        type="text"
                                        value={editingProvider.name}
                                        onChange={e => setEditingProvider({ ...editingProvider, name: e.target.value })}
                                    />
                                </div>
                                <div className="form-group">
                                    <label>API 地址 (Base URL)</label>
                                    <input
                                        type="text"
                                        value={editingProvider.baseUrl}
                                        onChange={e => setEditingProvider({ ...editingProvider, baseUrl: e.target.value })}
                                    />
                                </div>
                                <div className="form-group">
                                    <label>API Key (密钥)</label>
                                    <input
                                        type="password"
                                        value={editingProvider.apiKey}
                                        onChange={e => setEditingProvider({ ...editingProvider, apiKey: e.target.value })}
                                    />
                                </div>
                                <div className="form-group model-picker-card">
                                    <div className="model-label-row">
                                        <div>
                                            <label>可用模型</label>
                                            <div className={`model-hint ${providerModelsError ? 'error' : ''}`}>
                                                {providerModelsError
                                                    ? providerModelsError
                                                    : availableProviderModels.length > 0
                                                        ? `已获取 ${availableProviderModels.length} 个模型，已选择 ${editingProvider.models.length} 个`
                                                        : '填写 Base URL 和 API Key 后将自动获取模型列表'}
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            className="btn-refresh-models"
                                            onClick={fetchProviderModels}
                                            disabled={providerModelsLoading}
                                        >
                                            {providerModelsLoading ? '获取中...' : '获取模型'}
                                        </button>
                                    </div>

                                    {availableProviderModels.length > 0 ? (
                                        <>
                                            <div className="model-picker-actions">
                                                <button
                                                    type="button"
                                                    onClick={() => setEditingProvider({ ...editingProvider, models: availableProviderModels })}
                                                >
                                                    全选
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setEditingProvider({ ...editingProvider, models: [] })}
                                                >
                                                    清空
                                                </button>
                                            </div>
                                            <div className="model-option-list" role="listbox" aria-label="可用模型" aria-multiselectable="true">
                                                {availableProviderModels.map(m => {
                                                    const selected = editingProvider.models.includes(m);
                                                    return (
                                                        <button
                                                            key={m}
                                                            type="button"
                                                            className={`model-option ${selected ? 'selected' : ''}`}
                                                            role="option"
                                                            aria-selected={selected}
                                                            onClick={() => {
                                                                const nextModels = selected
                                                                    ? editingProvider.models.filter(model => model !== m)
                                                                    : [...editingProvider.models, m];
                                                                setEditingProvider({ ...editingProvider, models: nextModels });
                                                            }}
                                                        >
                                                            <span className="model-option-icon"><Zap size={13} /></span>
                                                            <span className="model-option-name" title={m}>{m}</span>
                                                            {selected && <Check size={14} className="model-option-check" />}
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        </>
                                    ) : (
                                        <div className="model-empty-state">
                                            <Zap size={18} />
                                            <span>暂无模型列表</span>
                                        </div>
                                    )}
                                </div>
                            </div>
                            <div className="modal-footer provider-modal-footer">
                                <button className="btn-cancel" onClick={() => setShowAddModal(false)}>取消</button>
                                <button className="btn-confirm" onClick={handleSaveProvider}>确认保存</button>
                            </div>
                        </div>
                    </div>
                )
            }
        </div >
    );
}
