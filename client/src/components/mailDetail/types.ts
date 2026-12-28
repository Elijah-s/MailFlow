import type { EmailPatch } from '../../api/types/mail';
import type { Email } from '../../api/client';
import type { CurrentUser } from '../../auth/authorization';

export interface MailDetailProps {
    emailId: string | null;
    onClose: () => void;
    onUpdate?: () => void;
    onEmailPatched?: (patch: EmailPatch) => void;
    onReply?: (email: Email) => void; // Lifted reply editor trigger
    onNavigateEmail?: (emailId: string) => void;
    user?: CurrentUser;
    onOpenKnowledge?: (email: Email) => void;
    onCurrentKnowledgeEmail?: (email: Email | null) => void;
    /** Inserts an AI suggested reply into the lifted reply editor, remembering which suggestion it was. */
    onBeforeInsertSuggestion?: (email: Email) => boolean;
    onInsertSuggestion?: (email: Email, text: string, suggestionId: string) => boolean;
}

export interface TranslationSegment {
    original: string;
    translated: string;
}

export interface Category {
    id: number;
    name: string;
    displayName: string;
    color?: string | null;
}

export interface SameSenderEmail {
    id: number;
    subject: string;
    receivedAt: string;
    handlingStatus: string | null;
    isReplied: boolean;
}
