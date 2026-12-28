import { AlertCircle, LogOut, X } from 'lucide-react';

interface UnsavedChangesDialogProps {
    open: boolean;
    onCancel: () => void;
    onDiscard: () => void;
}

export default function UnsavedChangesDialog({ open, onCancel, onDiscard }: UnsavedChangesDialogProps) {
    if (!open) return null;
    return (
        <div className="bot-notification-dialog-backdrop" role="presentation">
            <section className="bot-notification-dialog" role="dialog" aria-modal="true" aria-labelledby="bot-notification-unsaved-title">
                <div className="bot-notification-dialog-heading">
                    <span className="bot-notification-warning-icon" aria-hidden="true"><AlertCircle size={18} /></span>
                    <div>
                        <h2 id="bot-notification-unsaved-title">放弃未保存修改？</h2>
                        <p>离开详情会丢弃当前本地草稿；分区切换不会丢草稿。</p>
                    </div>
                </div>
                <div className="bot-notification-dialog-actions">
                    <button type="button" className="bot-notification-secondary" onClick={onCancel}>
                        <X size={15} />继续编辑
                    </button>
                    <button type="button" className="bot-notification-danger" onClick={onDiscard}>
                        <LogOut size={15} />放弃并离开
                    </button>
                </div>
            </section>
        </div>
    );
}
