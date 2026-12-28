export type HandlingStatus = 'replied_closed' | 'replied_followup' | 'pending_verification' | 'on_hold';

export interface Ticket {
    id: number;
    emailId: number;
    category: string;
    status: 'open' | 'in-progress' | 'resolved' | 'closed';
    priority: 'low' | 'medium' | 'high' | 'urgent';
    assignedTo: number | null;
    notes: string | null;
    receivedAt: string;
    email?: {
        id: number;
        subject: string;
        from: string;
        receivedAt: string;
        folder?: string;
        category?: string | null;
        handlingStatus?: HandlingStatus | null;
        isReplied?: boolean;
        isForwarded?: boolean;
        preview?: string;
        notes?: string | null;
        hasNotes?: boolean;
        senderNotePreview?: string | null;
    };
    assignee?: {
        id: number;
        displayName: string;
    };
    replier?: {
        id: number;
        displayName: string;
    };
    handler?: {
        id: number;
        displayName: string;
    } | null;
    handlerSource?: 'reply' | 'assignment' | 'event' | null;
}

export interface Category {
    id: number;
    name: string;
    displayName: string;
    color?: string | null;
}

export type DashboardModule = 'overview' | 'tickets' | 'agent-stats' | 'analytics' | 'quality-review' | 'dispute-logs' | 'api-info' | 'token-usage' | 'chat';

export interface MailAccount {
    id: number;
    email: string;
    externalCode: string;
    externalCodeLocked?: boolean;
    externalCodeLegacy?: boolean;
}

import type { DashboardPermissionUser } from '../../utils/dashboardPermissions';

export interface DashboardProps {
    currentUser?: DashboardPermissionUser;
    onOpenEmail?: (emailId: number, accountId: number) => void;
}
