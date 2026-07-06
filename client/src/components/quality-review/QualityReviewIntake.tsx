import { useRef, useState } from 'react';
import { ChevronDown, Loader, Search, Shuffle, Tag, Trash2, Upload, Users } from 'lucide-react';
import { api, type QualityReviewEmailSummary, type QualityReviewHandlerGroup } from '../../api/client';
import DateRangePicker from '../DateRangePicker';
import { QualityReviewDropdown } from './QualityReviewShared';
import type { DropdownOption, QualityReviewReferenceData } from './qualityReviewTypes';
import { formatDate } from './qualityReviewUtils';

export default function QualityReviewIntake({
    accountId,
    reference,
    onMessage,
    onError,
    onQueueChanged,
}: {
    accountId: number;
    reference: QualityReviewReferenceData;
    onMessage: (message: string) => void;
    onError: (message: string | null) => void;
    onQueueChanged: () => void;
}) {
    const [candidates, setCandidates] = useState<QualityReviewEmailSummary[]>([]);
    const [selectedCandidateIds, setSelectedCandidateIds] = useState<Set<number>>(new Set());
    const [candidateCategory, setCandidateCategory] = useState('');
    const [handlerGroup, setHandlerGroup] = useState<QualityReviewHandlerGroup>('agent');
    const [receivedFrom, setReceivedFrom] = useState('');
    const [receivedTo, setReceivedTo] = useState('');
    const [sampleSize, setSampleSize] = useState(20);
    const [actionLoading, setActionLoading] = useState(false);
    const [hasSearchedCandidates, setHasSearchedCandidates] = useState(false);
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const candidateSearchSeqRef = useRef(0);
    const activeActionRef = useRef<'candidate_search' | 'manual_batch' | 'random_sample' | 'category_filter' | null>(null);

    const categoryOptions: DropdownOption[] = [
        ...reference.categories.map(item => ({ value: item.name, label: item.displayName || item.name, color: item.color || '#808080' })),
    ];
    const handlerGroupOptions: DropdownOption[] = [
        { value: 'agent', label: '客服组', icon: <Users size={14} /> },
        { value: 'support', label: '支持组', icon: <Users size={14} /> },
        { value: 'all', label: '全部人员', icon: <Users size={14} /> },
    ];

    const resetCandidateSearch = () => {
        candidateSearchSeqRef.current += 1;
        setCandidates([]);
        setSelectedCandidateIds(new Set());
        setHasSearchedCandidates(false);
        if (activeActionRef.current === 'candidate_search') {
            activeActionRef.current = null;
            setActionLoading(false);
        }
    };

    const searchCandidates = async () => {
        const searchSeq = candidateSearchSeqRef.current + 1;
        candidateSearchSeqRef.current = searchSeq;
        activeActionRef.current = 'candidate_search';
        setActionLoading(true);
        onError(null);
        try {
            const response = await api.getQualityReviewCandidates({
                accountId,
                category: candidateCategory || undefined,
                handlerGroup,
                receivedFrom: receivedFrom || undefined,
                receivedTo: receivedTo || undefined,
                limit: 50,
            });
            if (searchSeq !== candidateSearchSeqRef.current) return;
            setHasSearchedCandidates(true);
            setCandidates(response.candidates);
            setSelectedCandidateIds(new Set());
            onMessage(`候选搜索完成：${response.count} 条`);
        } catch (err) {
            if (searchSeq !== candidateSearchSeqRef.current) return;
            onError(err instanceof Error ? err.message : '候选搜索失败');
        } finally {
            if (searchSeq === candidateSearchSeqRef.current) {
                activeActionRef.current = null;
                setActionLoading(false);
            }
        }
    };

    const createManualBatch = async () => {
        if (selectedCandidateIds.size === 0) return;
        activeActionRef.current = 'manual_batch';
        setActionLoading(true);
        onError(null);
        try {
            const response = await api.createQualityReviewManualBatch({
                accountId,
                emailIds: [...selectedCandidateIds],
                reason: 'quality_review_intake_manual',
            });
            onMessage(`手工入队完成：新增 ${response.batch.createdCount}，重复 ${response.batch.skippedDuplicateCount}`);
            const createdEmailIds = new Set(response.results.filter(item => item.outcome === 'created').map(item => item.targetEmailId));
            if (createdEmailIds.size > 0) {
                setCandidates(current => current.filter(candidate => !createdEmailIds.has(candidate.id)));
            }
            setSelectedCandidateIds(new Set());
            onQueueChanged();
        } catch (err) {
            onError(err instanceof Error ? err.message : '手工入队失败');
        } finally {
            activeActionRef.current = null;
            setActionLoading(false);
        }
    };

    const createRandomBatch = async () => {
        activeActionRef.current = 'random_sample';
        setActionLoading(true);
        onError(null);
        try {
            const response = await api.createQualityReviewRandomBatch({
                accountId,
                filters: {
                    handlerGroup,
                    receivedFrom,
                    receivedTo,
                },
                sampleSize,
            });
            onMessage(`随机抽样完成：新增 ${response.batch.createdCount}，重复 ${response.batch.skippedDuplicateCount}，冷却跳过 ${response.batch.cooldownSkippedCount}`);
            onQueueChanged();
        } catch (err) {
            onError(err instanceof Error ? err.message : '随机抽样入队失败');
        } finally {
            activeActionRef.current = null;
            setActionLoading(false);
        }
    };

    const createCategoryBatch = async () => {
        if (!candidateCategory) return;
        activeActionRef.current = 'category_filter';
        setActionLoading(true);
        onError(null);
        try {
            const response = await api.createQualityReviewCategoryBatch({
                accountId,
                filters: {
                    category: candidateCategory,
                    handlerGroup,
                    receivedFrom,
                    receivedTo,
                },
            });
            onMessage(`问题类型入队完成：新增 ${response.batch.createdCount}，重复 ${response.batch.skippedDuplicateCount}，冷却跳过 ${response.batch.cooldownSkippedCount}`);
            onQueueChanged();
        } catch (err) {
            onError(err instanceof Error ? err.message : '按问题类型入队失败');
        } finally {
            activeActionRef.current = null;
            setActionLoading(false);
        }
    };

    const removeCandidate = (candidateId: number) => {
        setCandidates(current => current.filter(candidate => candidate.id !== candidateId));
        setSelectedCandidateIds(current => {
            if (!current.has(candidateId)) return current;
            const next = new Set(current);
            next.delete(candidateId);
            return next;
        });
    };

    return (
        <section className="qr-intake-panel" aria-label="质检入队操作">
            <div className="qr-intake-layout">
                <div className="qr-random-intake">
                    <div className="qr-intake-heading">
                        <h3>日常随机抽样</h3>
                    </div>
                    <DateRangePicker
                        startDate={receivedFrom}
                        endDate={receivedTo}
                        onChange={(start, end) => {
                            setReceivedFrom(start);
                            setReceivedTo(end);
                            resetCandidateSearch();
                        }}
                        align="left"
                        variant="compact"
                    />
                    <input className="qr-sample-size" type="number" min={1} max={200} value={sampleSize} aria-label="抽样数量" onChange={event => setSampleSize(Number(event.target.value))} />
                    <QualityReviewDropdown
                        value={handlerGroup}
                        options={handlerGroupOptions}
                        placeholder="客服组"
                        header="被质检客服范围"
                        onChange={value => {
                            setHandlerGroup(value as QualityReviewHandlerGroup);
                            resetCandidateSearch();
                        }}
                    />
                    <button className="qr-button primary" onClick={createRandomBatch} disabled={actionLoading || !receivedFrom || !receivedTo}><Shuffle size={15} />随机抽样</button>
                    {actionLoading && <span className="qr-inline-loading"><Loader size={14} />处理中...</span>}
                </div>

                <div className={`qr-advanced-intake ${advancedOpen ? 'open' : ''}`}>
                    <button type="button" className="qr-advanced-toggle" onClick={() => setAdvancedOpen(current => !current)} aria-expanded={advancedOpen} aria-label={advancedOpen ? '收起高级入队' : '展开高级入队'}>
                        <span>高级入队</span>
                        <small>按类型入队、候选搜索、手工指定</small>
                        <ChevronDown size={15} />
                    </button>
                    {advancedOpen && (
                        <>
                            <div className="qr-intake-controls advanced">
                                <QualityReviewDropdown
                                    value={candidateCategory}
                                    options={categoryOptions}
                                    placeholder={reference.categoriesLoading ? '加载问题类型...' : '问题类型筛选'}
                                    header="问题类型"
                                    disabled={reference.categoriesLoading || Boolean(reference.categoriesError)}
                                    onChange={value => {
                                        setCandidateCategory(value);
                                        resetCandidateSearch();
                                    }}
                                    onClear={() => {
                                        setCandidateCategory('');
                                        resetCandidateSearch();
                                    }}
                                    clearLabel="清空问题类型筛选"
                                />
                                <button className="qr-button primary" onClick={createCategoryBatch} disabled={actionLoading || !candidateCategory || !receivedFrom || !receivedTo}><Tag size={15} />按类型入队</button>
                                <button className="qr-button" onClick={searchCandidates} disabled={actionLoading}><Search size={15} />候选搜索</button>
                                <button className="qr-button" onClick={createManualBatch} disabled={actionLoading || selectedCandidateIds.size === 0}><Upload size={15} />手工入队 {selectedCandidateIds.size > 0 ? selectedCandidateIds.size : ''}</button>
                            </div>

                            {hasSearchedCandidates && (
                                <div className="qr-candidate-table">
                                    {candidates.length === 0 && <div className="qr-candidate-empty">当前筛选下没有可手工入队的候选邮件。</div>}
                                    {candidates.map(candidate => (
                                        <label key={candidate.id} className="qr-candidate-row">
                                            <input
                                                type="checkbox"
                                                checked={selectedCandidateIds.has(candidate.id)}
                                                onChange={event => {
                                                    const next = new Set(selectedCandidateIds);
                                                    if (event.target.checked) next.add(candidate.id);
                                                    else next.delete(candidate.id);
                                                    setSelectedCandidateIds(next);
                                                }}
                                            />
                                            <span className="qr-candidate-subject">{candidate.subject || `邮件 #${candidate.id}`}</span>
                                            <span>{reference.getCategoryLabel(candidate.category || candidate.ticketCategory || candidate.emailCategory)}</span>
                                            <span>{candidate.assignee?.displayName || '-'}</span>
                                            <span>{formatDate(candidate.receivedAt)}</span>
                                            <button
                                                type="button"
                                                className="qr-row-action danger"
                                                onClick={event => {
                                                    event.preventDefault();
                                                    event.stopPropagation();
                                                    removeCandidate(candidate.id);
                                                }}
                                                aria-label={`移除候选邮件 ${candidate.id}`}
                                            >
                                                <Trash2 size={13} />移除
                                            </button>
                                        </label>
                                    ))}
                                </div>
                            )}
                        </>
                    )}
                </div>
            </div>
        </section>
    );
}
