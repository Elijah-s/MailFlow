import { useEffect, useRef } from 'react';
import { Loader, RefreshCw } from 'lucide-react';
import type { QualityReviewEmailSummary } from '../../api/client';
import { useEmailTranslation } from '../../hooks/useEmailTranslation';
import { getEmailBodyText } from './qualityReviewUtils';

function EmailBodyBlock({ email, emptyText = '暂无内容' }: { email?: QualityReviewEmailSummary | null; emptyText?: string }) {
    const text = getEmailBodyText(email);
    if (!text) return <p className="qr-body-empty">{emptyText}</p>;
    return (
        <div className="qr-email-body">
            {text.split('\n').map((line, index) => (
                <p key={`${index}-${line.slice(0, 12)}`}>{line || ' '}</p>
            ))}
        </div>
    );
}

export default function ReviewReadableEmailPair({
    email,
    emptyText = '暂无内容',
    collapsed = false,
}: {
    email?: QualityReviewEmailSummary | null;
    emptyText?: string;
    collapsed?: boolean;
}) {
    const sourceText = getEmailBodyText(email);
    const {
        segments,
        loading,
        error,
        statusMessage,
        translate,
        loadCacheOnly,
        showTranslation,
        setShowTranslation,
    } = useEmailTranslation({
        emailId: email?.id || 0,
        sourceText,
    });
    const autoCacheLoadStartedRef = useRef(false);

    useEffect(() => {
        autoCacheLoadStartedRef.current = false;
    }, [email?.id]);

    useEffect(() => {
        if (!email?.id || !sourceText || autoCacheLoadStartedRef.current) return;
        autoCacheLoadStartedRef.current = true;
        void loadCacheOnly();
    }, [email?.id, loadCacheOnly, sourceText]);

    if (!sourceText) return <p className="qr-body-empty">{emptyText}</p>;
    const visibleSegments = collapsed && segments && segments.length > 0 ? segments.slice(0, 2) : segments;

    return (
        <div className={`qr-readable-body ${collapsed ? 'collapsed' : ''}`}>
            {error && <div className="qr-translation-error">{error}</div>}
            {loading && (!segments || segments.length === 0) && (
                <div className="qr-translation-placeholder">
                    正在准备中文对照，原文可先阅读。
                </div>
            )}

            {showTranslation && visibleSegments && visibleSegments.length > 0 ? (
                <div className="qr-comparison-view">
                    <div className="qr-comparison-header">
                        <div className="qr-comparison-header-cell"><span>原文</span></div>
                        <div className="qr-comparison-header-cell translated">
                            <span>译文</span>
                            <div className="qr-readable-actions">
                                {loading && <span className="qr-inline-loading"><Loader size={12} />{statusMessage || '翻译中...'}</span>}
                                <button type="button" className="qr-mini-button" onClick={() => setShowTranslation(false)} disabled={loading}>
                                    隐藏译文
                                </button>
                                <button type="button" className="qr-mini-button icon" onClick={() => void translate(true)} disabled={loading} aria-label="重新翻译">
                                    <RefreshCw size={12} />
                                </button>
                            </div>
                        </div>
                    </div>
                    <div className="qr-comparison-content-grid">
                        {visibleSegments.map((segment, index) => (
                            <div key={`orig-${index}-${segment.original.slice(0, 12)}`} className="qr-comparison-cell original" style={{ gridRow: index + 1, gridColumn: 1 }}>
                                <pre>{segment.original || '(原文匹配失败)'}</pre>
                            </div>
                        ))}
                        {visibleSegments.map((segment, index) => (
                            <div key={`trans-${index}-${segment.translated.slice(0, 12)}`} className="qr-comparison-cell translated" style={{ gridRow: index + 1, gridColumn: 2 }}>
                                <pre>{segment.translated || ' '}</pre>
                            </div>
                        ))}
                    </div>
                    {collapsed && <div className="qr-collapse-hint">内容已收起，点击标题行展开全文</div>}
                </div>
            ) : (
                <div className="qr-comparison-view">
                    <div className="qr-comparison-header">
                        <div className="qr-comparison-header-cell"><span>原文</span></div>
                        <div className="qr-comparison-header-cell translated">
                            <span>译文</span>
                            <div className="qr-readable-actions">
                                {loading && <span className="qr-inline-loading"><Loader size={12} />{statusMessage || '翻译中...'}</span>}
                                {!segments && !loading && (
                                    <button type="button" className="qr-mini-button" onClick={() => void translate()}>
                                        生成译文
                                    </button>
                                )}
                                {segments && segments.length > 0 && !loading && (
                                    <button type="button" className="qr-mini-button" onClick={() => setShowTranslation(true)}>
                                        显示译文
                                    </button>
                                )}
                                {error && !loading && (
                                    <button type="button" className="qr-mini-button" onClick={() => void translate(true)}>
                                        重试翻译
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>
                    <div className="qr-comparison-original-only">
                        {collapsed ? <p className="qr-body-preview">{sourceText.replace(/\s+/g, ' ').slice(0, 420)}...</p> : <EmailBodyBlock email={email} emptyText={emptyText} />}
                    </div>
                    {collapsed && <div className="qr-collapse-hint">内容已收起，点击标题行展开全文</div>}
                </div>
            )}
        </div>
    );
}
