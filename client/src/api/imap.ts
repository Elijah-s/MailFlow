import { API_BASE_URL, getAuthHeaders } from './shared';
import type { ImapIdleStatus } from './types/imap';

export const imapApi = {
    async getImapIdleStatus(): Promise<ImapIdleStatus> {
        const response = await fetch(`${API_BASE_URL}/imap-idle/status`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取 IMAP IDLE 状态失败');
        }
        return response.json();
    },
};
