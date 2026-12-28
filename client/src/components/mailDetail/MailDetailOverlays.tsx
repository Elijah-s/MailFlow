import { Check, Loader, X } from 'lucide-react';

interface MailDetailLightboxProps {
    image: string;
    onClose: () => void;
}

export function MailDetailLightbox({ image, onClose }: MailDetailLightboxProps) {
    return (
        <div className="lightbox-overlay" onClick={onClose}>
            <div className="lightbox-content" onClick={e => e.stopPropagation()}>
                <img src={image} alt="Preview" />
                <button className="lightbox-close" onClick={onClose}>
                    <X size={24} />
                </button>
            </div>
        </div>
    );
}

interface SubmitConfirmModalProps {
    categoryLabel: string;
    statusLabel: string;
    submitLoading: boolean;
    onClose: () => void;
    onSubmit: () => void;
}

export function SubmitConfirmModal({ categoryLabel, statusLabel, submitLoading, onClose, onSubmit }: SubmitConfirmModalProps) {
    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-content confirm-modal" onClick={e => e.stopPropagation()}>
                <div className="confirm-modal-header">
                    <span className="confirm-modal-icon">
                        <Check size={18} />
                    </span>
                    <div className="confirm-modal-title-block">
                        <h3>确认提交</h3>
                        <p>同步当前问题类型和处理状态到工单系统</p>
                    </div>
                </div>
                <div className="confirm-details">
                    <div className="confirm-detail-row">
                        <strong>问题类型</strong>
                        <span>{categoryLabel}</span>
                    </div>
                    <div className="confirm-detail-row">
                        <strong>处理状态</strong>
                        <span>{statusLabel}</span>
                    </div>
                </div>
                <div className="modal-actions">
                    <button
                        className="btn-cancel"
                        onClick={onClose}
                        disabled={submitLoading}
                    >
                        取消
                    </button>
                    <button
                        className="btn-confirm"
                        onClick={onSubmit}
                        disabled={submitLoading}
                    >
                        {submitLoading ? <Loader size={14} className="spinning" /> : <Check size={14} />}
                        {submitLoading ? '同步中...' : '确认提交'}
                    </button>
                </div>
            </div>
        </div>
    );
}
