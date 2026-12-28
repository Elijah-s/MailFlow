import type { Email } from '../../api/client';
import { getRecipientDisplayState } from '../../utils/recipientDisplayState';

interface MailDetailBodyAlertsProps {
    email: Email;
    recipientDisplayState: ReturnType<typeof getRecipientDisplayState> | null;
}

export function MailDetailBodyAlerts({ email, recipientDisplayState }: MailDetailBodyAlertsProps) {
    return (
        <>
            {/* 争议退款用户警示 */}
            {email.disputeInfo?.hasDispute && (
                <div className="dispute-alert">
                    <span className="dispute-icon">⚠️</span>
                    <span className="dispute-text">
                        争议退款用户 | {email.disputeInfo.orderCount} 笔争议 | 总金额: {email.disputeInfo.totalAmount}
                        {email.disputeInfo.latestDisputeAt && (
                            <> | 最近争议: {new Date(email.disputeInfo.latestDisputeAt).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })}</>
                        )}
                    </span>
                </div>
            )}

            {recipientDisplayState?.showRecipientWarning && (
                <div
                    style={{
                        marginBottom: 12,
                        padding: '10px 12px',
                        borderRadius: 8,
                        background: 'rgba(255, 193, 7, 0.12)',
                        border: '1px solid rgba(255, 193, 7, 0.35)',
                        color: 'var(--text-primary)',
                        fontSize: 13,
                        lineHeight: 1.5,
                    }}
                >
                    {recipientDisplayState.recipientWarningMessage}
                </div>
            )}
        </>
    );
}
