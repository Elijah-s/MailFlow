import { AlertCircle, Eye, Loader } from 'lucide-react';
import { useRef, type KeyboardEvent } from 'react';

import type { BotNotificationTemplateKind } from '../../api/client';

export interface NotificationPreviewState {
    text: string;
    characterCount: number | null;
    pending: boolean;
    error: string | null;
}

interface NotificationPreviewProps {
    activeKind: BotNotificationTemplateKind;
    base: NotificationPreviewState;
    analysis: NotificationPreviewState;
    baseDirty: boolean;
    analysisDirty: boolean;
    onKindChange: (kind: BotNotificationTemplateKind) => void;
}

export default function NotificationPreview({
    activeKind,
    base,
    analysis,
    baseDirty,
    analysisDirty,
    onKindChange,
}: NotificationPreviewProps) {
    const baseTabRef = useRef<HTMLButtonElement | null>(null);
    const analysisTabRef = useRef<HTMLButtonElement | null>(null);
    const current = activeKind === 'base' ? base : analysis;
    const dirty = activeKind === 'base' ? baseDirty : analysisDirty;
    const activeTabId = `bot-notification-preview-tab-${activeKind}`;

    const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        let nextKind: BotNotificationTemplateKind | null = null;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            nextKind = activeKind === 'base' ? 'analysis' : 'base';
        } else if (event.key === 'Home') {
            nextKind = 'base';
        } else if (event.key === 'End') {
            nextKind = 'analysis';
        }
        if (!nextKind) return;
        event.preventDefault();
        onKindChange(nextKind);
        (nextKind === 'base' ? baseTabRef : analysisTabRef).current?.focus();
    };

    return (
        <aside className="bot-notification-preview" aria-labelledby="bot-notification-preview-title">
            <div className="bot-notification-preview-heading">
                <h2 id="bot-notification-preview-title">
                    <Eye size={16} aria-hidden="true" />
                    消息检查台
                </h2>
                <span>{dirty ? '草稿' : '已保存'}</span>
            </div>
            <div className="bot-notification-segments" role="tablist" aria-label="预览消息类型">
                <button
                    ref={baseTabRef}
                    id="bot-notification-preview-tab-base"
                    type="button"
                    role="tab"
                    aria-selected={activeKind === 'base'}
                    aria-controls="bot-notification-preview-panel"
                    tabIndex={activeKind === 'base' ? 0 : -1}
                    onClick={() => onKindChange('base')}
                    onKeyDown={handleTabKeyDown}
                >
                    基础通知
                </button>
                <button
                    ref={analysisTabRef}
                    id="bot-notification-preview-tab-analysis"
                    type="button"
                    role="tab"
                    aria-selected={activeKind === 'analysis'}
                    aria-controls="bot-notification-preview-panel"
                    tabIndex={activeKind === 'analysis' ? 0 : -1}
                    onClick={() => onKindChange('analysis')}
                    onKeyDown={handleTabKeyDown}
                >
                    高峰分析
                </button>
            </div>
            <div className="bot-notification-preview-caption">
                <span>示例预览</span>
                {current.characterCount !== null && <span>{current.characterCount} 字符</span>}
            </div>
            <pre
                id="bot-notification-preview-panel"
                className={`bot-notification-message-surface${current.error ? ' has-error' : ''}`}
                role="tabpanel"
                aria-labelledby={activeTabId}
                aria-live="polite"
            >{current.text || '等待有效模板预览'}</pre>
            <div className="bot-notification-preview-state" aria-live="polite">
                {current.pending && (
                    <span className="is-pending"><Loader size={13} className="bot-notification-spin" />正在校验草稿...</span>
                )}
                {!current.pending && current.error && (
                    <span className="is-error"><AlertCircle size={13} />{current.error}，已保留上次有效预览。</span>
                )}
                {!current.pending && !current.error && (
                    <span className="is-valid">模板预览已校验</span>
                )}
            </div>
        </aside>
    );
}
