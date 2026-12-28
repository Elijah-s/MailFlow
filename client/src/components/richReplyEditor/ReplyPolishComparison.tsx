import { useRef } from 'react';
import { Sparkles, RefreshCw, X, Check, Edit3, Loader, Languages } from 'lucide-react';

interface ReplyPolishComparisonProps {
    isPolishing: boolean;
    polishResult: string | null;
    polishedChinese: string | null;
    originalText: string;
    detectedLanguage: string;
    targetLanguage: string;
    onOriginalTextChange: (value: string) => void;
    onRepolish: () => Promise<void>;
    onCancel: () => void;
    onApply: () => void;
}

function syncScrollByRatio(source: HTMLDivElement, target: HTMLDivElement) {
    const sourceMax = Math.max(0, source.scrollHeight - source.clientHeight);
    const targetMax = Math.max(0, target.scrollHeight - target.clientHeight);
    if (targetMax <= 0) {
        target.scrollTop = 0;
        return;
    }
    const ratio = sourceMax > 0 ? (source.scrollTop / sourceMax) : 0;
    target.scrollTop = ratio * targetMax;
}

export default function ReplyPolishComparison({
    isPolishing,
    polishResult,
    polishedChinese,
    originalText,
    detectedLanguage,
    targetLanguage,
    onOriginalTextChange,
    onRepolish,
    onCancel,
    onApply,
}: ReplyPolishComparisonProps) {
    const polishedScrollRef = useRef<HTMLDivElement | null>(null);
    const reviewScrollRef = useRef<HTMLDivElement | null>(null);
    const isSyncingScrollRef = useRef(false);

    const polishedParas = (polishResult || '').split('\n\n').map(p => p.trim()).filter(Boolean);
    const chineseParas = polishedChinese ? polishedChinese.split('\n\n').map(p => p.trim()).filter(Boolean) : [];
    const rowCount = Math.max(polishedParas.length, chineseParas.length, 1);

    return (
        <div className="polish-comparison">
            <div className="comparison-header">
                <span className="flex items-center gap-2">
                    <Sparkles size={16} className="text-gold" />
                    AI 智能润色建议
                    <span style={{ fontSize: '12px', opacity: 0.8, marginLeft: '4px' }}>(原文语言: {detectedLanguage} → 回复语言: {targetLanguage})</span>
                </span>
                <div className="comparison-actions">
                    <button
                        className="btn-repolish"
                        onClick={onRepolish}
                        disabled={isPolishing}
                    >
                        <RefreshCw size={14} className={isPolishing ? 'spinning' : ''} />
                        <span>{isPolishing ? '润色中...' : '重新润色'}</span>
                    </button>
                    <button className="btn-cancel" onClick={onCancel}>
                        <X size={14} />
                        <span>取消</span>
                    </button>
                    <button
                        className="btn-apply"
                        onClick={onApply}
                        disabled={isPolishing || !polishResult?.trim()}
                    >
                        <Check size={14} />
                        <span>应用更改</span>
                    </button>
                </div>
            </div>

            {/* Three-column layout: Draft | Polished | Chinese Review */}
            <div className="polish-layout">
                <div className="polish-panel polish-panel-draft">
                    <div className="polish-panel-header">
                        <Edit3 size={14} />
                        <span>编辑草稿（可修改后重新润色）</span>
                    </div>
                    <div className="polish-panel-body">
                        <textarea
                            className="draft-editor"
                            value={originalText}
                            onChange={(e) => onOriginalTextChange(e.target.value)}
                            placeholder="在这里编辑您的草稿..."
                        />
                    </div>
                </div>

                <div className="polish-panel polish-panel-polished">
                    <div className="polish-panel-header">
                        <Sparkles size={14} />
                        <span>润色后（{targetLanguage || '生成中...'}）</span>
                        {isPolishing && <Loader size={12} className="spinning" style={{ marginLeft: '8px' }} />}
                    </div>
                    <div
                        className="polish-panel-body polish-scroll"
                        ref={polishedScrollRef}
                        onScroll={() => {
                            if (isSyncingScrollRef.current) return;
                            const source = polishedScrollRef.current;
                            const target = reviewScrollRef.current;
                            if (!source || !target) return;
                            isSyncingScrollRef.current = true;
                            syncScrollByRatio(source, target);
                            requestAnimationFrame(() => {
                                isSyncingScrollRef.current = false;
                            });
                        }}
                    >
                        {polishedParas.length > 0 ? (
                            Array.from({ length: rowCount }).map((_, index) => (
                                <div className="polish-paragraph" key={`polished-${index}`}>
                                    <pre>{polishedParas[index] || ''}</pre>
                                </div>
                            ))
                        ) : isPolishing ? (
                            <div className="polish-paragraph streaming-placeholder">
                                <pre style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>
                                    正在生成中...
                                </pre>
                            </div>
                        ) : null}
                        {isPolishing && polishedParas.length > 0 && (
                            <span className="streaming-cursor">▌</span>
                        )}
                        <div className="polish-padding"></div>
                    </div>
                </div>

                <div className="polish-panel polish-panel-review">
                    <div className="polish-panel-header">
                        <Languages size={14} />
                        <span>中文对照（审核用）</span>
                    </div>
                    <div
                        className="polish-panel-body polish-scroll"
                        ref={reviewScrollRef}
                        onScroll={() => {
                            if (isSyncingScrollRef.current) return;
                            const source = reviewScrollRef.current;
                            const target = polishedScrollRef.current;
                            if (!source || !target) return;
                            isSyncingScrollRef.current = true;
                            syncScrollByRatio(source, target);
                            requestAnimationFrame(() => {
                                isSyncingScrollRef.current = false;
                            });
                        }}
                    >
                        {polishedChinese ? (
                            <>
                                {Array.from({ length: rowCount }).map((_, index) => (
                                    <div className="polish-paragraph" key={`review-${index}`}>
                                        <pre>{chineseParas[index] || ''}</pre>
                                    </div>
                                ))}
                            </>
                        ) : (
                            <div className="polish-empty" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                {isPolishing ? '生成中...' : '未生成中文对照'}
                            </div>
                        )}
                        <div className="polish-padding"></div>
                    </div>
                </div>
            </div>
        </div>
    );
}
