import { Clock3, History, RefreshCcw, Split } from 'lucide-react';

import type { BotNotificationDeliveryPolicy } from '../../api/client';

interface NotificationPolicySummaryProps {
    policy: BotNotificationDeliveryPolicy;
}

export default function NotificationPolicySummary({ policy }: NotificationPolicySummaryProps) {
    return (
        <aside className="bot-notification-policy" aria-labelledby="bot-notification-policy-title">
            <h2 id="bot-notification-policy-title">发送策略</h2>
            <dl>
                <div>
                    <Clock3 size={15} aria-hidden="true" />
                    <dt>汇总周期</dt>
                    <dd>{policy.schedule === 'hourly' ? '每个自然小时' : policy.schedule} · {policy.timezone}</dd>
                </div>
                <div>
                    <Split size={15} aria-hidden="true" />
                    <dt>拆分方式</dt>
                    <dd>{policy.splitBy === 'business_line' ? '按业务线分别发送' : policy.splitBy}</dd>
                </div>
                <div>
                    <History size={15} aria-hidden="true" />
                    <dt>历史邮件</dt>
                    <dd>{policy.historicalIncluded ? '计入通知' : '不补发、不计入'}</dd>
                </div>
                <div>
                    <RefreshCcw size={15} aria-hidden="true" />
                    <dt>失败处理</dt>
                    <dd>{policy.retryMode === 'bounded' ? '有界重试' : policy.retryMode}</dd>
                </div>
            </dl>
            <p>基础消息优先，AI 分析失败不会影响数量通知。</p>
        </aside>
    );
}
