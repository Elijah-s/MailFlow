import { CheckCheck, X } from 'lucide-react';

interface MailDetailActionFeedbackProps {
    feedback: { type: 'success' | 'info' | 'error'; message: string };
}

export function MailDetailActionFeedback({ feedback }: MailDetailActionFeedbackProps) {
    return (
        <div className={`mail-detail-action-feedback ${feedback.type}`}>
            {feedback.type === 'error' ? <X size={15} /> : <CheckCheck size={15} />}
            <span>{feedback.message}</span>
        </div>
    );
}
