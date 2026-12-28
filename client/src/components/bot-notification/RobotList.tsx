import { Copy, Plus, RefreshCw, Search, Settings, Trash2 } from 'lucide-react';

import type {
    BotNotificationAiProvider,
    BotNotificationBusinessLine,
    BotNotificationRobot,
    BotNotificationRobotListParams,
} from '../../api/client';

interface RobotListProps {
    robots: BotNotificationRobot[];
    businessLines: BotNotificationBusinessLine[];
    providers?: BotNotificationAiProvider[];
    loading: boolean;
    error: string | null;
    nextCursor: string | null;
    total: number;
    filters: Required<Pick<BotNotificationRobotListParams, 'q' | 'status'>> & { businessLineId: number | null };
    onFiltersChange: (filters: Required<Pick<BotNotificationRobotListParams, 'q' | 'status'>> & { businessLineId: number | null }) => void;
    onApplyFilters: () => void;
    onNextPage: () => void;
    onRefresh: () => void;
    onCreate: () => void;
    onConfigure: (robot: BotNotificationRobot) => void;
    onCopy: (robot: BotNotificationRobot) => void;
    onDelete: (robot: BotNotificationRobot) => void;
}

function businessLineLabel(robot: BotNotificationRobot, businessLines: BotNotificationBusinessLine[]): string {
    const version = robot.savedVersion || robot.activeVersion;
    if (!version) return '未保存范围';
    if (version.scope.mode === 'all') return '全部业务线';
    if (version.scope.accountIds.length === 0) return '未选择业务线';
    const labels = version.scope.accountIds.map(accountId => {
        const line = businessLines.find(candidate => candidate.id === accountId);
        return line?.externalCode || `#${accountId}`;
    });
    return labels.join('、');
}

function providerName(providerId: string | null, providers: BotNotificationAiProvider[]): string | null {
    if (!providerId) return null;
    return providers.find(provider => provider.id === providerId)?.name || providerId;
}

function modelSummary(robot: BotNotificationRobot, providers: BotNotificationAiProvider[]): string {
    const version = robot.savedVersion || robot.activeVersion;
    if (!robot.aiEnabled || !version) return 'AI 关闭';
    const provider = providerName(version.analysis.primary.providerId, providers);
    const model = version.analysis.primary.model;
    return provider && model ? `${provider} / ${model}` : 'AI 路由未完整';
}

function credentialLabel(robot: BotNotificationRobot): { label: string; tone: 'success' | 'warning' | 'failed' } {
    if (robot.credentialState === 'invalid') return { label: '凭据异常', tone: 'failed' };
    if (robot.credentialState === 'configured') return { label: robot.signingSecretConfigured ? '凭据完整' : '已配置 Webhook', tone: 'success' };
    return { label: '待配置凭据', tone: 'warning' };
}

function deliveryLabel(robot: BotNotificationRobot): string {
    const delivery = robot.lastDelivery;
    if (!delivery) return '暂无投递';
    if (delivery.status === 'sent') return '最近已发送';
    if (delivery.status === 'failed') return '最近投递失败';
    if (delivery.status === 'unknown') return '回执不确定';
    if (delivery.status === 'cancelled') return '最近已取消';
    return '最近处理中';
}

export default function RobotList({
    robots,
    businessLines,
    providers = [],
    loading,
    error,
    nextCursor,
    total,
    filters,
    onFiltersChange,
    onApplyFilters,
    onNextPage,
    onRefresh,
    onCreate,
    onConfigure,
    onCopy,
    onDelete,
}: RobotListProps) {
    return (
        <section className="bot-notification-robot-list" aria-labelledby="bot-notification-robot-list-title" aria-busy={loading}>
            <div className="bot-notification-list-toolbar">
                <div>
                    <h2 id="bot-notification-robot-list-title">机器人列表</h2>
                    <p>已显示 {robots.length}/{total} 个 · 时区 Asia/Shanghai</p>
                </div>
                <div className="bot-notification-list-actions">
                    <button
                        type="button"
                        className="bot-notification-icon-button"
                        aria-label="刷新机器人列表"
                        title="刷新机器人列表"
                        onClick={onRefresh}
                        disabled={loading}
                    >
                        <RefreshCw size={14} className={loading ? 'bot-notification-spin' : undefined} />
                    </button>
                    <button type="button" className="bot-notification-primary" onClick={onCreate}>
                        <Plus size={15} />新增机器人
                    </button>
                </div>
            </div>
            <div className="bot-notification-filter-row">
                <label>
                    <span>搜索</span>
                    <div className="bot-notification-search-field">
                        <Search size={14} aria-hidden="true" />
                        <input
                            aria-label="搜索机器人"
                            value={filters.q}
                            placeholder="名称或群备注"
                            onChange={event => onFiltersChange({ ...filters, q: event.target.value })}
                        />
                    </div>
                </label>
                <label>
                    <span>状态</span>
                    <select
                        aria-label="状态筛选"
                        value={filters.status}
                        onChange={event => onFiltersChange({ ...filters, status: event.target.value as typeof filters.status })}
                    >
                        <option value="all">全部</option>
                        <option value="enabled">已启用</option>
                        <option value="disabled">已停用</option>
                        <option value="deleted">已删除</option>
                    </select>
                </label>
                <label>
                    <span>业务线</span>
                    <select
                        aria-label="业务线筛选"
                        value={filters.businessLineId ?? ''}
                        onChange={event => onFiltersChange({
                            ...filters,
                            businessLineId: event.target.value ? Number(event.target.value) : null,
                        })}
                    >
                        <option value="">全部业务线</option>
                        {businessLines.map(line => (
                            <option key={line.id} value={line.id}>{line.externalCode} · {line.displayName}</option>
                        ))}
                    </select>
                </label>
                <button type="button" className="bot-notification-secondary" onClick={onApplyFilters}>
                    筛选
                </button>
            </div>

            {error && <p className="bot-notification-field-error" role="alert">{error}</p>}
            {!error && robots.length === 0 && !loading && <p className="bot-notification-empty-state">没有匹配的机器人。</p>}
            {robots.length > 0 && (
                <div className="bot-notification-robot-table" role="table" aria-label="机器人列表">
                    <div className="bot-notification-robot-head" role="row">
                        <span role="columnheader">机器人/群备注</span>
                        <span role="columnheader">接收范围</span>
                        <span role="columnheader">状态</span>
                        <span role="columnheader">AI 策略</span>
                        <span role="columnheader">最近投递</span>
                        <span role="columnheader">操作</span>
                    </div>
                    {robots.map(item => {
                        const credential = credentialLabel(item);
                        return (
                            <div className="bot-notification-robot-row" role="row" key={item.id}>
                                <div role="cell" className="bot-notification-robot-name-cell">
                                    <strong>{item.name}</strong>
                                    <span>{item.note || '无群备注'}</span>
                                </div>
                                <div role="cell">{businessLineLabel(item, businessLines)}</div>
                                <div role="cell">
                                    <span className={`bot-notification-status-pill ${item.enabled ? 'success' : 'muted'}`}>
                                        {item.enabled ? '已启用' : '已停用'}
                                    </span>
                                    <span className={`bot-notification-status-pill ${credential.tone}`}>{credential.label}</span>
                                </div>
                                <div role="cell">
                                    <span>{modelSummary(item, providers)}</span>
                                    <small>阈值 &gt; {(item.savedVersion || item.activeVersion)?.analysis.threshold ?? '--'}</small>
                                </div>
                                <div role="cell">{deliveryLabel(item)}</div>
                                <div role="cell" className="bot-notification-row-actions">
                                    <button type="button" aria-label={`配置${item.name}`} title="配置" onClick={() => onConfigure(item)}>
                                        <Settings size={15} />
                                    </button>
                                    <button type="button" aria-label={`复制${item.name}`} title="复制非敏感配置" onClick={() => onCopy(item)}>
                                        <Copy size={15} />
                                    </button>
                                    <button type="button" aria-label={`删除${item.name}`} title="删除" onClick={() => onDelete(item)}>
                                        <Trash2 size={15} />
                                    </button>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
            <div className="bot-notification-pagination-row">
                <span>{loading ? '加载中...' : `已显示 ${robots.length} 条`}</span>
                <button type="button" className="bot-notification-secondary" disabled={!nextCursor || loading} onClick={onNextPage}>
                    下一页
                </button>
            </div>
        </section>
    );
}
