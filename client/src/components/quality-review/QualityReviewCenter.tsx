import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle, RefreshCw } from 'lucide-react';
import { api, type EmailCategory, type QualityReviewOverviewResponse, type QualityReviewReviewer } from '../../api/client';
import QualityReviewWorkbench from './QualityReviewWorkbench';
import QualityReviewPool from './QualityReviewPool';
import QualityReviewStats from './QualityReviewStats';
import QualityReviewDetails from './QualityReviewDetails';
import type { QualityReviewCenterProps, QualityReviewTab } from './qualityReviewTypes';
import { formatPercent, toQualityReviewUserMessage } from './qualityReviewUtils';
import './QualityReviewCenter.css';

const TABS: Array<{ value: QualityReviewTab; label: string }> = [
    { value: 'workbench', label: '我的工作台' },
    { value: 'details', label: '质检明细' },
    { value: 'pool', label: '质检池' },
    { value: 'stats', label: '质检统计' },
];

export default function QualityReviewCenter({ accountId, readOnly = false, currentUserId = null }: QualityReviewCenterProps) {
    const [activeTab, setActiveTab] = useState<QualityReviewTab>('workbench');
    const [categories, setCategories] = useState<EmailCategory[]>([]);
    const [reviewers, setReviewers] = useState<QualityReviewReviewer[]>([]);
    const [categoriesLoading, setCategoriesLoading] = useState(false);
    const [categoriesError, setCategoriesError] = useState<string | null>(null);
    const [overview, setOverview] = useState<QualityReviewOverviewResponse | null>(null);
    const [overviewLoading, setOverviewLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [actionMessage, setActionMessage] = useState<string | null>(null);
    const [refreshSignal, setRefreshSignal] = useState(0);
    useEffect(() => {
        if (!actionMessage) return undefined;
        const timer = window.setTimeout(() => setActionMessage(null), 3200);
        return () => window.clearTimeout(timer);
    }, [actionMessage]);

    useEffect(() => {
        let cancelled = false;
        const loadReferenceData = async () => {
            setCategoriesLoading(true);
            setCategoriesError(null);
            try {
                const [categoryData, reviewerData] = await Promise.all([
                    api.getCategories(),
                    api.getQualityReviewReviewers(),
                ]);
                if (!cancelled) {
                    setCategories(categoryData.filter(item => item.isActive !== false));
                    setReviewers(reviewerData.reviewers);
                }
            } catch (err) {
                if (!cancelled) {
                    setCategoriesError(err instanceof Error ? err.message : '基础筛选数据加载失败');
                }
            } finally {
                if (!cancelled) setCategoriesLoading(false);
            }
        };
        loadReferenceData();
        return () => {
            cancelled = true;
        };
    }, []);

    const handleError = useCallback((message: string | null) => {
        setError(toQualityReviewUserMessage(message));
    }, []);

    const loadOverview = useCallback(async () => {
        if (!accountId) return;
        setOverviewLoading(true);
        try {
            const response = await api.getQualityReviewOverview({ accountId });
            setOverview(response);
        } catch (err) {
            handleError(err instanceof Error ? err.message : '加载质检概览失败');
        } finally {
            setOverviewLoading(false);
        }
    }, [accountId, handleError]);

    useEffect(() => {
        void loadOverview();
    }, [loadOverview, refreshSignal]);

    const reference = useMemo(() => ({
        categories,
        reviewers,
        categoriesLoading,
        categoriesError,
        getCategoryLabel: (value?: string | null) => {
            if (!value) return '未分类';
            return categories.find(item => item.name === value)?.displayName || value;
        },
    }), [categories, categoriesError, categoriesLoading, reviewers]);

    const handleQueueChanged = useCallback(() => {
        setRefreshSignal(value => value + 1);
        void loadOverview();
    }, [loadOverview]);

    if (!accountId) {
        return <div className="quality-review-module empty">请选择业务线后查看质检中心。</div>;
    }

    return (
        <div className="quality-review-module">
            <header className="qr-center-header">
                <div className="qr-title-line">
                    <h2>质检中心</h2>
                </div>
                <nav className="qr-tabs" aria-label="质检中心工作区">
                    {TABS.map(tab => (
                        <button
                            key={tab.value}
                            type="button"
                            className={activeTab === tab.value ? 'active' : ''}
                            onClick={() => setActiveTab(tab.value)}
                        >
                            {tab.label}
                        </button>
                    ))}
                </nav>
                <div className="qr-header-tools">
                    <button className="qr-icon-button" onClick={handleQueueChanged} disabled={overviewLoading} aria-label="刷新质检中心">
                        <RefreshCw size={16} />
                    </button>
                </div>
            </header>

            {activeTab === 'workbench' && (
                <dl className="qr-overview-strip">
                    <div><dt>待处理</dt><dd>{overview?.pending ?? '-'}</dd></div>
                    <div><dt>未接单</dt><dd>{overview?.unassigned ?? '-'}</dd></div>
                    <div><dt>我的待办</dt><dd>{overview?.mineActive ?? '-'}</dd></div>
                    <div><dt>今日完成</dt><dd>{overview?.mineCompletedToday ?? '-'}</dd></div>
                    <div><dt>不通过率</dt><dd className={overview && overview.failedRate > 0.1 ? 'is-warn' : undefined}>{formatPercent(overview?.failedRate)}</dd></div>
                </dl>
            )}

            {categoriesError && <div className="qr-alert error"><AlertCircle size={16} />问题类型加载失败：{categoriesError}</div>}
            {error && <div className="qr-alert error"><AlertCircle size={16} />{error}</div>}
            {actionMessage && <div className="qr-alert success"><CheckCircle size={16} />{actionMessage}</div>}

            {activeTab === 'workbench' && (
                <QualityReviewWorkbench
                    accountId={accountId}
                    reference={reference}
                    onMessage={message => {
                        setActionMessage(message);
                        handleQueueChanged();
                    }}
                    onError={handleError}
                    refreshSignal={refreshSignal}
                    overview={overview}
                    currentUserId={currentUserId}
                    readOnly={readOnly}
                />
            )}
            {activeTab === 'pool' && (
                <QualityReviewPool
                    accountId={accountId}
                    reference={reference}
                    onMessage={message => {
                        setActionMessage(message);
                        handleQueueChanged();
                    }}
                    onError={handleError}
                    refreshSignal={refreshSignal}
                    readOnly={readOnly}
                />
            )}
            {activeTab === 'details' && (
                <QualityReviewDetails
                    accountId={accountId}
                    reference={reference}
                    onError={handleError}
                    refreshSignal={refreshSignal}
                />
            )}
            {activeTab === 'stats' && (
                <QualityReviewStats
                    accountId={accountId}
                    reference={reference}
                    onError={handleError}
                />
            )}
        </div>
    );
}
