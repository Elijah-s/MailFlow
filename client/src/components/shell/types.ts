import type { SearchParams } from '../../api/client';

export type ActiveModule =
    | 'dashboard'
    | 'mail'
    | 'replyAudit'
    | 'config'
    | 'botNotification'
    | 'ai'
    | 'aiReply'
    | 'users'
    | 'announcement'
    | 'faq'
    | 'knowledgeConfig';

export const ACTIVE_MODULES: ActiveModule[] = [
    'dashboard',
    'mail',
    'replyAudit',
    'config',
    'botNotification',
    'ai',
    'aiReply',
    'users',
    'announcement',
    'faq',
    'knowledgeConfig',
];

export type SearchMode = NonNullable<SearchParams['mode']>;

export interface SearchFilters {
    subject: string;
    from: string;
    to: string;
    dateFrom: string;
    dateTo: string;
    hasAttachment: boolean;
    unreadOnly: boolean;
    assignedTo: string;
    replyStatus: string;
    handlingStatus: string;
}
