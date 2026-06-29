import { describe, expect, it } from 'vitest';

import { getRecipientDisplayState } from './recipientDisplayState';

describe('getRecipientDisplayState', () => {
    it('does not show warning for normal outgoing mail', () => {
        expect(getRecipientDisplayState({
            direction: 'outgoing',
            to: 'user@example.com',
            cc: null,
            bcc: null,
            recipientInfoIncomplete: false,
            accountEmail: 'sender@example.com',
        })).toEqual({
            showRecipientWarning: false,
            recipientWarningMessage: null,
            recipientFallbackNote: null,
        });
    });

    it('shows warning and fallback note for incomplete sent copy', () => {
        expect(getRecipientDisplayState({
            direction: 'outgoing',
            to: 'sender@example.com',
            cc: null,
            bcc: null,
            recipientInfoIncomplete: true,
            recipientInfoReason: 'sent_copy_missing_recipients',
            accountEmail: 'sender@example.com',
        })).toEqual({
            showRecipientWarning: true,
            recipientWarningMessage: '该邮件由外部客户端发送，IMAP 已发送副本未保留真实密送对象，系统无法恢复完整收件人信息。',
            recipientFallbackNote: '当前值为系统回退值，不代表真实收件人',
        });
    });

    it('does not show fallback note when bcc exists', () => {
        expect(getRecipientDisplayState({
            direction: 'outgoing',
            to: 'sender@example.com',
            cc: null,
            bcc: 'hidden@example.com',
            recipientInfoIncomplete: false,
            accountEmail: 'sender@example.com',
        }).recipientFallbackNote).toBeNull();
    });

    it('does not show warning for incoming mail', () => {
        expect(getRecipientDisplayState({
            direction: 'incoming',
            to: 'receiver@example.com',
            cc: null,
            bcc: null,
            recipientInfoIncomplete: true,
            recipientInfoReason: 'sent_copy_missing_recipients',
            accountEmail: 'receiver@example.com',
        }).showRecipientWarning).toBe(false);
    });
});
