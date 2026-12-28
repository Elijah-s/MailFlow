import { AlertCircle, CheckCircle2, CircleDashed, Clock3, Loader, RefreshCw, XCircle } from 'lucide-react';

import type { BotNotificationDelivery } from '../../api/client';

interface DeliveryLogProps {
    deliveries: BotNotificationDelivery[];
    loading: boolean;
    error: string | null;
    onRefresh: () => void;
}

const ERROR_LABELS: Record<string, string> = {
    BOT_NOTIFICATION_PROVIDER_REJECTED: '平台拒绝请求',
    BOT_NOTIFICATION_PROVIDER_TIMEOUT: '机器人平台超时',
    BOT_NOTIFICATION_SECRET_DECRYPT_FAILED: '签名密钥不可用',
    BOT_NOTIFICATION_NOT_CONFIGURED: '缺少连接配置',
    BOT_NOTIFICATION_TEMPLATE_UNKNOWN_VARIABLE: '模板变量无效',
    BOT_ANALYSIS_MODEL_UNAVAILABLE: 'AI 模型已失效',
    BOT_ANALYSIS_ID_PARTITION_INVALID: '分析结果分区校验失败',
    BOT_NOTIFICATION_ANALYSIS_NOT_AVAILABLE: '分析未成功，未发送预警',
    BOT_ANALYSIS_PROVIDER_EMPTY_RESPONSE: 'AI 返回空内容',
    BOT_ANALYSIS_PROVIDER_OUTPUT_LIMIT: 'AI 输出达到长度上限，结果不完整',
    BOT_ANALYSIS_PROVIDER_INVALID_RESPONSE: 'AI 返回内容格式异常',
    BOT_ANALYSIS_SCHEMA_INVALID: 'AI 分析结果格式校验失败',
    BOT_ANALYSIS_PROVIDER_TIMEOUT: 'AI 请求超时',
    BOT_ANALYSIS_PROVIDER_TRANSPORT: 'AI 服务连接失败',
    BOT_ANALYSIS_PROVIDER_RETRYABLE: 'AI 服务暂时不可用或限流',
    BOT_ANALYSIS_PROVIDER_REJECTED: 'AI 服务拒绝请求',
};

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

function deliveryStatusLabel(status: string): { label: string; tone: 'pending' | 'success' | 'failed' | 'cancelled' | 'unknown' } {
    if (status === 'sent') return { label: '已发送', tone: 'success' };
    if (status === 'failed') return { label: '投递失败', tone: 'failed' };
    if (status === 'cancelled') return { label: '已取消', tone: 'cancelled' };
    if (status === 'unknown') return { label: '回执不确定', tone: 'unknown' };
    if (status === 'waiting_analysis') return { label: '等待分析', tone: 'pending' };
    if (status === 'retrying_delivery') return { label: '投递重试中', tone: 'pending' };
    if (status === 'sending') return { label: '发送中', tone: 'pending' };
    return { label: '等待发送', tone: 'pending' };
}

function analysisProgress(delivery: BotNotificationDelivery): string {
    const analysis = delivery.analysis;
    if (!analysis) return '无分析任务';
    const total = analysis.sourceEmailCount ?? 0;
    const done = analysis.analyzedEmailCount ?? 0;
    const phase = analysis.progressPhase === 'map' ? '逐封分类' : analysis.progressPhase === 'reduce' ? '问题汇总' : '阶段未知';
    if (analysis.status === 'queued') return analysis.lastErrorCode === 'BOT_NOTIFICATION_ANALYSIS_WAITING_FOR_BASE' ? '等待基础通知' : '等待分析';
    if (analysis.status === 'retrying_analysis') return `等待分析重试 · ${phase} · ${done}/${total}`;
    if (analysis.status === 'analyzing') return `分析中 · ${phase} · ${done}/${total}`;
    if (analysis.status === 'succeeded') return `分析完成 · ${done}/${total}`;
    if (analysis.status === 'failed') return `分析失败 · ${ERROR_LABELS[analysis.lastErrorCode || ''] || '原因待查'}`;
    if (analysis.status === 'cancelled') return '分析已取消';
    return '分析状态未知';
}

function modelLabel(delivery: BotNotificationDelivery): string {
    if (!delivery.analysis) return '无需 AI 分析';
    if (!delivery.analysis.providerUsed || !delivery.analysis.modelUsed) return '未记录模型信息';
    return `${delivery.analysis.providerUsed} / ${delivery.analysis.modelUsed}`;
}

function errorLabel(delivery: BotNotificationDelivery): string {
    if (!delivery.lastErrorCode) return delivery.status === 'unknown' ? '回执不确定' : '暂无错误';
    return ERROR_LABELS[delivery.lastErrorCode] || '脱敏错误';
}

function DeliveryStatusIcon({ tone }: { tone: ReturnType<typeof deliveryStatusLabel>['tone'] }) {
    if (tone === 'success') return <CheckCircle2 size={14} aria-hidden="true" />;
    if (tone === 'failed') return <XCircle size={14} aria-hidden="true" />;
    if (tone === 'unknown') return <AlertCircle size={14} aria-hidden="true" />;
    if (tone === 'pending') return <Loader size={14} className="bot-notification-spin" aria-hidden="true" />;
    return <CircleDashed size={14} aria-hidden="true" />;
}

export default function DeliveryLog({ deliveries, loading, error, onRefresh }: DeliveryLogProps) {
    return (
        <section className="bot-notification-delivery-log" aria-labelledby="bot-notification-delivery-log-title" aria-busy={loading}>
            <div className="bot-notification-section-heading">
                <div>
                    <h2 id="bot-notification-delivery-log-title">投递记录</h2>
                    <p>{deliveries.length > 0 ? `已显示 ${deliveries.length} 条 · 时区 Asia/Shanghai` : '时区 Asia/Shanghai'}</p>
                </div>
                <button
                    type="button"
                    className="bot-notification-icon-button"
                    aria-label="刷新投递记录"
                    title="刷新投递记录"
                    onClick={onRefresh}
                    disabled={loading}
                >
                    <RefreshCw size={14} className={loading ? 'bot-notification-spin' : undefined} />
                </button>
            </div>
            {error && <p className="bot-notification-field-error" role="alert">{error}</p>}
            {!error && deliveries.length === 0 && !loading && <p className="bot-notification-empty-state">暂无投递记录。</p>}
            {deliveries.length > 0 && (
                <div className="bot-notification-delivery-table" role="table" aria-label="机器人投递记录">
                    <div className="bot-notification-delivery-head" role="row">
                        <span role="columnheader">类型/状态</span>
                        <span role="columnheader">业务线与窗口</span>
                        <span role="columnheader">分析与模型</span>
                        <span role="columnheader">回执</span>
                    </div>
                    {deliveries.map(delivery => {
                        const status = deliveryStatusLabel(delivery.status);
                        return (
                            <div className="bot-notification-delivery-row" role="row" key={delivery.id}>
                                <div role="cell">
                                    <strong>{delivery.messageType === 'base' ? '基础通知' : '高峰分析'}</strong>
                                    <span className={`bot-notification-result-status ${status.tone}`}>
                                        <DeliveryStatusIcon tone={status.tone} />{status.label}
                                    </span>
                                    <small>发送尝试 {delivery.attempts}/{delivery.maxAttempts}</small>
                                </div>
                                <div role="cell">
                                    <strong>{delivery.businessLine}</strong>
                                    <span>{formatDateTime(delivery.windowStartedAt)} - {formatDateTime(delivery.windowClosedAt)}</span>
                                    {delivery.nextRunAt && <small>下次：{formatDateTime(delivery.nextRunAt)}</small>}
                                </div>
                                <div role="cell">
                                    <span>{analysisProgress(delivery)}</span>
                                    <small>{modelLabel(delivery)}</small>
                                    {delivery.analysis?.progressUpdatedAt && (
                                        <small><Clock3 size={12} aria-hidden="true" />进度：{formatDateTime(delivery.analysis.progressUpdatedAt)}</small>
                                    )}
                                </div>
                                <div role="cell">
                                    <span>{errorLabel(delivery)}</span>
                                    <small>{delivery.lastHttpStatus ? `HTTP ${delivery.lastHttpStatus}` : '无 HTTP 状态'}</small>
                                    <small>{delivery.lastProviderCode ? `Provider ${delivery.lastProviderCode}` : '无平台码'}</small>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </section>
    );
}
