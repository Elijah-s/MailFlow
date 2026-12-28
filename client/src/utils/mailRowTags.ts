import type { EmailListItem } from '../api/client';
import { getExternalCodeDisplayLabel } from './accountDisplay';

const TERMINAL_REPLY_PROCESS_STATUSES = ['replied_closed', 'replied_followup', 'on_hold'];

interface MailRowTag {
    key: string;
    label: string;
    className: string;
}

interface MailRowTagOptions {
    isMyTasks?: boolean;
    isMyProcessed?: boolean;
    isSearchMode?: boolean;
}

function isHandledByReplyProcess(email: EmailListItem) {
    return Boolean(email.isReplied) || TERMINAL_REPLY_PROCESS_STATUSES.includes(email.handlingStatus || '');
}

function shouldShowBusinessLineTag(options: MailRowTagOptions) {
    return !options.isSearchMode && (Boolean(options.isMyTasks) || Boolean(options.isMyProcessed));
}

export function getMailRowTags(email: EmailListItem, options: MailRowTagOptions = {}) {
    const tags: MailRowTag[] = [];
    if (email.hasDispute || email.disputeInfo?.hasDispute) {
        tags.push({ key: 'dispute', label: '争议', className: 'tag-dispute' });
    }
    if (shouldShowBusinessLineTag(options)) {
        tags.push({
            key: 'business-line',
            label: getExternalCodeDisplayLabel(email.MailAccount?.externalCode),
            className: 'tag-business-line',
        });
    }
    if (['replied_closed', 'replied_followup'].includes(email.handlingStatus || '') || (!email.isForwarded && !email.handlingStatus && isHandledByReplyProcess(email))) {
        tags.push({ key: 'replied', label: '已回复', className: 'tag-replied' });
    }
    if (!email.isForwarded && email.handlingStatus === 'pending_verification') {
        tags.push({ key: 'pending', label: '待核实', className: 'tag-pending' });
    }
    if (!email.isForwarded && email.handlingStatus === 'on_hold') {
        tags.push({ key: 'on_hold', label: '搁置', className: 'tag-onhold' });
    }
    if (email.isForwarded) {
        tags.push({ key: 'forwarded', label: '已转发', className: 'tag-forwarded' });
    }
    if (email.assignee) {
        tags.push({ key: 'assigned', label: email.assignee.displayName, className: 'tag-assigned' });
    }
    if (email.hasAttachment) {
        tags.push({ key: 'attachment', label: '附件', className: 'tag-attachment' });
    }
    if (email.hasNotes || email.notes?.trim()) {
        tags.push({ key: 'notes', label: '备注', className: 'tag-notes' });
    }
    if (options.isSearchMode && email.folder) {
        tags.push({ key: 'folder', label: email.folder === 'INBOX' ? '收件' : email.folder, className: 'tag-folder' });
    }
    return tags;
}
