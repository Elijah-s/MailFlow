import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ExternalLink, Image as ImageIcon, Link2, Loader, RefreshCw } from 'lucide-react';
import type { Email } from '../../api/client';
import {
    prepareComparisonLinkPlan,
    renderVerifiedOriginalComparisonText,
    renderVerifiedTranslatedComparisonText,
    type AuthoritativeLinkOccurrence,
    type BilingualLinkContext,
} from './externalFiles';
import type { TranslationSegment } from './types';

interface MailDetailSmartViewProps {
    email: Email;
    showTranslation: boolean;
    translationLoading: boolean;
    translationError: string | null;
    translationSegments: TranslationSegment[] | null;
    translationButtonLabel: string;
    translationStatusMessage: string | null;
    onToggleTranslation: () => void;
    onTranslate: (force?: boolean) => void;
    visibleSourceBody: string | null;
    threadCount: number;
    sanitizedHtml: string | null;
    plainBody: string;
    inlineImageCount: number;
    remoteImageError: boolean;
    onRetryImages: () => void;
    bilingualLinkContext: BilingualLinkContext;
}

function renderLinkBarItems(links: AuthoritativeLinkOccurrence[], groupKey: string) {
    return links.map((link, idx) => {
        const isHttp = link.kind === 'http';
        const displayLabel = link.isImageOnly ? '图片链接' : (link.label || link.displayTarget);
        return (
            <a
                key={`${groupKey}-${link.id}-${idx}`}
                href={link.href}
                target={isHttp ? '_blank' : undefined}
                rel={isHttp ? 'noopener noreferrer' : undefined}
                className="comparison-links-bar-item"
                title={link.href}
            >
                <span className="comparison-links-bar-label">{displayLabel}</span>
                <span className="comparison-links-bar-host">{link.displayTarget}</span>
                {isHttp && <ExternalLink size={11} className="comparison-links-bar-icon" />}
            </a>
        );
    });
}

export function MailDetailSmartView({
    email,
    showTranslation,
    translationLoading,
    translationError,
    translationSegments,
    translationButtonLabel,
    translationStatusMessage,
    onToggleTranslation,
    onTranslate,
    visibleSourceBody,
    threadCount,
    sanitizedHtml,
    plainBody,
    inlineImageCount,
    remoteImageError,
    onRetryImages,
    bilingualLinkContext,
}: MailDetailSmartViewProps) {
    const [failedImageScope, setFailedImageScope] = useState<string | null>(null);
    const [imageRenderKey, setImageRenderKey] = useState(0);
    const htmlContainerRef = useRef<HTMLDivElement | null>(null);
    const currentImageScope = `${email.id}:${imageRenderKey}:${sanitizedHtml || ''}`;
    const imageLoadFailed = failedImageScope === currentImageScope;

    // Capture-phase error listener detects real <img> load failures inside dangerouslySetInnerHTML
    useEffect(() => {
        const container = htmlContainerRef.current;
        if (!container || showTranslation) return undefined;

        const handleMediaError = (event: Event) => {
            const target = event.target as HTMLElement | null;
            if (target && target.tagName === 'IMG') {
                setFailedImageScope(currentImageScope);
            }
        };
        container.addEventListener('error', handleMediaError, true);
        return () => {
            container.removeEventListener('error', handleMediaError, true);
        };
    }, [showTranslation, currentImageScope]);

    const handleRetryImageLoad = () => {
        setFailedImageScope(null);
        setImageRenderKey(prev => prev + 1);
        onRetryImages();
    };

    const linkPlan = useMemo(() => {
        if (!translationSegments || translationSegments.length === 0) return null;
        return prepareComparisonLinkPlan(translationSegments, bilingualLinkContext);
    }, [translationSegments, bilingualLinkContext]);

    if (!showTranslation) {
        const showImageFailureBar = remoteImageError || imageLoadFailed;
        return (
            <div className="full-original-content pane-content">
                <div className="original-view-actions">
                    <button
                        className="btn-translate"
                        onClick={onToggleTranslation}
                        disabled={translationLoading}
                    >
                        {translationLoading ? (
                            <><Loader size={13} className="spinning" />{translationStatusMessage || '翻译中...'}</>
                        ) : (translationButtonLabel)}
                    </button>
                    <button
                        className="btn-retranslate"
                        onClick={() => onTranslate(true)}
                        disabled={translationLoading}
                        title="重新翻译"
                    >
                        <RefreshCw size={13} />
                    </button>
                </div>
                {visibleSourceBody && email?.body && visibleSourceBody !== email.body && threadCount > 1 && (
                    <div className="body-extracted-notice">
                        已提取最新可见内容，历史引用已移至下方往来记录
                    </div>
                )}
                {showImageFailureBar && (
                    <div className="body-image-error-notice">
                        <span className="body-notice-text">
                            <AlertCircle size={14} />
                            部分图片加载失败（可能因网络或外部图源暂时不可用）
                        </span>
                        <button
                            type="button"
                            className="body-notice-action"
                            onClick={handleRetryImageLoad}
                        >
                            重试加载图片
                        </button>
                    </div>
                )}
                {sanitizedHtml ? (
                    <div
                        key={`html-${email.id}-${imageRenderKey}`}
                        ref={htmlContainerRef}
                        dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
                    />
                ) : plainBody ? (
                    <pre>{plainBody}</pre>
                ) : (
                    <div className="empty-body-subject-display">
                        <p className="empty-body-label">（此邮件无正文内容，以下为邮件标题）</p>
                        <p className="empty-body-subject-text">{email?.subject || ''}</p>
                    </div>
                )}
            </div>
        );
    }

    if (translationLoading) {
        return (
            <div className="translation-loading">
                <Loader size={16} className="spinning" /> 翻译中...
            </div>
        );
    }

    if (translationError) {
        return <div className="translation-empty">{translationError}</div>;
    }

    if (!translationSegments || translationSegments.length === 0 || !linkPlan) {
        return <div className="translation-empty">暂无翻译结果</div>;
    }

    const totalUnmatchedLinks = linkPlan.unmatchedBodyLinks.length + linkPlan.unmatchedQuotedLinks.length;

    // 左右对照 - 列优先布局 (Column-First Layout)
    // DOM 顺序：所有原文 → 所有译文，避免跨列文本选择
    return (
        <div className="smart-comparison-view">
            <div className="comparison-header">
                <div className="header-cell">
                    <span>原文</span>
                </div>
                <div className="header-cell translated">
                    <span>译文</span>
                    <div className="comparison-header-actions">
                        <button
                            className="btn-translate"
                            onClick={onToggleTranslation}
                            disabled={translationLoading}
                        >
                            {translationLoading ? (
                                <><Loader size={13} className="spinning" />{translationStatusMessage || '翻译中...'}</>
                            ) : (translationButtonLabel)}
                        </button>
                        <button
                            className="btn-retranslate"
                            onClick={() => onTranslate(true)}
                            disabled={translationLoading}
                            title="重新翻译"
                        >
                            <RefreshCw size={13} />
                        </button>
                    </div>
                </div>
            </div>

            {inlineImageCount > 0 && (
                <div className="comparison-inline-image-notice">
                    <span className="body-notice-text">
                        <ImageIcon size={14} />
                        正文包含 {inlineImageCount} 张图片（对照模式仅展示文字）
                    </span>
                    <button
                        type="button"
                        className="body-notice-action"
                        onClick={onToggleTranslation}
                    >
                        查看原文与图片
                    </button>
                </div>
            )}

            <div className="comparison-content-grid">
                {/* 先渲染所有原文（左列） */}
                {translationSegments.map((segment, index) => {
                    const rowPlan = linkPlan.rows[index];
                    return (
                        <div
                            className="comparison-cell original-cell"
                            key={`orig-${index}`}
                            style={{ gridRow: index + 1, gridColumn: 1 }}
                        >
                            {segment.original
                                ? renderVerifiedOriginalComparisonText(
                                    segment.original,
                                    rowPlan?.originalSpans || [],
                                    `orig-${index}`,
                                )
                                : <pre>(原文匹配失败)</pre>}
                        </div>
                    );
                })}
                {/* 再渲染所有译文（右列） */}
                {translationSegments.map((segment, index) => {
                    const rowPlan = linkPlan.rows[index];
                    return (
                        <div
                            className="comparison-cell translated-cell"
                            key={`trans-${index}`}
                            style={{ gridRow: index + 1, gridColumn: 2 }}
                        >
                            {segment.translated
                                ? renderVerifiedTranslatedComparisonText(
                                    segment.translated,
                                    rowPlan?.translatedAllowedTargets || new Set<string>(),
                                    rowPlan?.translatedChips || [],
                                    Boolean(rowPlan?.suppressTranslatedLinks),
                                    `trans-${index}`,
                                )
                                : <pre> </pre>}
                        </div>
                    );
                })}
            </div>

            {totalUnmatchedLinks > 0 && (
                <div className="comparison-links-bar">
                    <div className="comparison-links-bar-title">
                        <Link2 size={13} />
                        <span>原文链接（{totalUnmatchedLinks}）</span>
                    </div>
                    {linkPlan.unmatchedBodyLinks.length > 0 && (
                        <div className="comparison-links-bar-group">
                            <span className="comparison-links-bar-group-label">正文链接</span>
                            <div className="comparison-links-bar-list">
                                {renderLinkBarItems(linkPlan.unmatchedBodyLinks, 'body')}
                            </div>
                        </div>
                    )}
                    {linkPlan.unmatchedQuotedLinks.length > 0 && (
                        <div className="comparison-links-bar-group">
                            <span className="comparison-links-bar-group-label">历史引用链接</span>
                            <div className="comparison-links-bar-list">
                                {renderLinkBarItems(linkPlan.unmatchedQuotedLinks, 'quoted')}
                            </div>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
