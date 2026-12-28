import type { Email } from './mail';

export interface OutboundSendResponse {
    success: boolean;
    messageId: string;
    sentEmail?: Email;
}
