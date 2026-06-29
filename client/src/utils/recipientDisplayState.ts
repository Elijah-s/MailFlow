interface RecipientDisplayStateInput {
    direction?: 'incoming' | 'outgoing';
    to?: string | null;
    cc?: string | null;
    bcc?: string | null;
    recipientInfoIncomplete?: boolean;
    recipientInfoReason?: string | null;
    accountEmail?: string | null;
}

export interface RecipientDisplayState {
    showRecipientWarning: boolean;
    recipientWarningMessage: string | null;
    recipientFallbackNote: string | null;
}

const SENT_COPY_WARNING = '该邮件由外部客户端发送，IMAP 已发送副本未保留真实密送对象，系统无法恢复完整收件人信息。';

export function getRecipientDisplayState(input: RecipientDisplayStateInput): RecipientDisplayState {
    const isOutgoing = input.direction === 'outgoing';
    const isIncomplete = Boolean(input.recipientInfoIncomplete)
        && input.recipientInfoReason === 'sent_copy_missing_recipients'
        && isOutgoing;

    const hasCc = Boolean(String(input.cc || '').trim());
    const hasBcc = Boolean(String(input.bcc || '').trim());
    const normalizedTo = String(input.to || '').trim().toLowerCase();
    const normalizedAccountEmail = String(input.accountEmail || '').trim().toLowerCase();

    return {
        showRecipientWarning: isIncomplete,
        recipientWarningMessage: isIncomplete ? SENT_COPY_WARNING : null,
        recipientFallbackNote: isIncomplete && !hasCc && !hasBcc && normalizedTo && normalizedTo === normalizedAccountEmail
            ? '当前值为系统回退值，不代表真实收件人'
            : null,
    };
}
