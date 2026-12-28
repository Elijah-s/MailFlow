import { Archive, FileX, Inbox, Mail, Send, Trash2 } from 'lucide-react';
import type { MailAccount } from '../../api/client';
import { isSpamFolderName } from '../../utils/spamFolder';

// Standard folders to show in "全部" mode (cross-account)
export const ALL_MODE_FOLDERS = ['INBOX', 'SENT', 'ARCHIVE', 'TRASH', 'Junk', 'Drafts'];

function getFolderSortRank(folderName: string) {
    const lower = folderName.toLowerCase();
    if (lower === 'inbox' || lower.includes('收件')) return 0;
    if (lower.includes('sent') || folderName.includes('已发送')) return 1;
    if (lower.includes('archive') || folderName.includes('归档')) return 2;
    if (lower.includes('trash') || folderName.includes('删除')) return 3;
    if (isSpamFolderName(folderName)) return 4;
    if (lower.includes('draft') || folderName.includes('草稿')) return 5;
    return 99;
}

export function getFolderTabLabel(folderName: string) {
    const lower = folderName.toLowerCase();
    if (lower === 'inbox' || lower.includes('收件')) return '收件';
    if (lower.includes('archive') || folderName.includes('归档')) return '归档';
    if (isSpamFolderName(folderName)) return '垃圾';
    if (lower.includes('trash') || folderName.includes('删除')) return '删除';
    if (lower.includes('sent') || folderName.includes('已发送')) return '已发';
    if (lower.includes('draft') || folderName.includes('草稿')) return '草稿';
    return folderName;
}

export function sortMailFolders(folders: string[]) {
    return [...folders].sort((a, b) => {
        const rankDelta = getFolderSortRank(a) - getFolderSortRank(b);
        if (rankDelta !== 0) return rankDelta;
        return getFolderTabLabel(a).localeCompare(getFolderTabLabel(b), 'zh-CN');
    });
}

export function getFolderIcon(folderName: string) {
    const lower = folderName.toLowerCase();
    if (lower === 'inbox' || lower.includes('收件')) return Inbox;
    if (lower.includes('archive') || folderName.includes('归档')) return Archive;
    if (lower.includes('sent') || folderName.includes('已发送')) return Send;
    if (isSpamFolderName(folderName)) return FileX;
    if (lower.includes('trash') || folderName.includes('删除')) return Trash2;
    return Mail;
}

export function parseActiveAccountContext(activeFolder: string) {
    if (!activeFolder || activeFolder.startsWith('my-')) return null;
    // "all-FOLDERNAME" format: cross-account folder filter
    if (activeFolder.startsWith('all-')) {
        return { accountId: null, folderName: activeFolder.slice(4) };
    }

    const separatorIndex = activeFolder.indexOf('-');
    if (separatorIndex <= 0) return null;

    const accountId = Number.parseInt(activeFolder.slice(0, separatorIndex), 10);
    const folderName = activeFolder.slice(separatorIndex + 1);
    if (!Number.isFinite(accountId) || !folderName) return null;

    return { accountId, folderName };
}

export function resolveInboxFolderForAccount(accounts: MailAccount[], accountId: number) {
    const account = accounts.find(item => item.id === accountId);
    const folders = account?.folders || [];
    const inboxFolder = folders.find((folderName: string) => {
        const lower = folderName.toLowerCase();
        return lower === 'inbox' || lower.includes('收件');
    });
    return inboxFolder || 'INBOX';
}

export function resolveSentFolderForAccount(accounts: MailAccount[], accountId: number) {
    const account = accounts.find(item => item.id === accountId);
    const folders = account?.folders || [];
    const sentFolder = folders.find((folderName: string) => {
        const lower = folderName.toLowerCase();
        return lower === '已发送' || lower === 'sent' || lower === 'sent mail' || lower === 'sent items' || lower === '[gmail]/sent mail' || lower.includes('已发');
    });
    return sentFolder || '已发送';
}

export function isAbortError(error: unknown) {
    return (
        typeof error === 'object'
        && error !== null
        && 'name' in error
        && error.name === 'AbortError'
    );
}
