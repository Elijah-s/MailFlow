import { useEffect, useState } from 'react';
import { AlertCircle, ChevronLeft, ChevronRight, ExternalLink, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import type {
    MailAccount,
    ReplyAuditFilters,
    ReplyAuditMessage,
    ReplyAuditMessageType,
    ReplyAuditMessagesResponse,
    ReplyAuditSource,
    ReplyAuditSummary,
    UserInfo,
} from '../api/client';
import DateRangePicker from './DateRangePicker';
import { DataPageTop, KpiRow, RankList, SectionLabel } from './dataPage/DataPage';
import { StatusDot } from './settingsPage/SettingsPage';
import type { StatusTone } from './settingsPage/SettingsPage';
import './ReplyAudit.css';

interface ReplyAuditProps {
    onNavigateEmail: (emailId: number, accountId: number) => void;
}

const PAGE_SIZE = 50;

const SOURCE_LABELS: Record<ReplyAuditSource, string> = {
    system: '系统发送',
    external_client: '外部客户端',
    unknown: '未知来源',
};

const MESSAGE_TYPE_LABELS: Record<ReplyAuditMessageType, string> = {
    reply: '回复',
    forward: '转发',
    direct_send: '主动发送',
    unknown: '待核对记录',
};

function toDateInput(value: Date) {
    return value.toISOString().slice(0, 10);
}

function getDefaultDateRange() {
    const now = new Date();
    const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    return {
        dateFrom: toDateInput(start),
        dateTo: toDateInput(now),
    };
}

function formatDateTime(value: string | null) {
    if (!value) return '-';
    return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    }).format(new Date(value));
}

const SOURCE_TONES: Record<ReplyAuditSource, StatusTone> = {
    system: 'ok',
    external_client: 'info',
    unknown: 'warn',
};

function formatCount(value: number) {
    return new Intl.NumberFormat('zh-CN').format(value);
}

function getSenderName(message: ReplyAuditMessage) {
    return message.senderUser?.displayName || message.senderUser?.username || '未知发送人';
}

export default function ReplyAudit({ onNavigateEmail }: ReplyAuditProps) {
    const defaultRange = getDefaultDateRange();
    const [filters, setFilters] = useState<ReplyAuditFilters>({
        dateFrom: defaultRange.dateFrom,
        dateTo: defaultRange.dateTo,
        page: 1,
        pageSize: PAGE_SIZE,
    });
    const [summary, setSummary] = useState<ReplyAuditSummary | null>(null);
    const [messages, setMessages] = useState<ReplyAuditMessagesResponse | null>(null);
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [senders, setSenders] = useState<UserInfo[]>([]);
    const [subjectKeywordDraft, setSubjectKeywordDraft] = useState('');
    const [recipientKeywordDraft, setRecipientKeywordDraft] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        void Promise.all([
            api.getAccounts().then(setAccounts),
            api.getUsers().then(response => {
                setSenders(response.users.filter(user => user.department === 'agent' || user.department === 'support'));
            }),
        ]).catch(err => {
            console.error('Failed to load reply audit filters', err);
        });
    }, []);

    useEffect(() => {
        let ignore = false;
        const loadData = async () => {
            setLoading(true);
            setError(null);
            try {
                const [nextSummary, nextMessages] = await Promise.all([
                    api.getReplyAuditSummary(filters),
                    api.getReplyAuditMessages(filters),
                ]);
                if (!ignore) {
                    setSummary(nextSummary);
                    setMessages(nextMessages);
                }
            } catch (err) {
                if (!ignore) {
                    setError(err instanceof Error ? err.message : '回复审计加载失败');
                    setSummary(null);
                    setMessages(null);
                }
            } finally {
                if (!ignore) setLoading(false);
            }
        };

        void loadData();
        return () => {
            ignore = true;
        };
    }, [filters]);

    useEffect(() => {
        const timer = window.setTimeout(() => {
            setFilters(previous => {
                if (
                    (previous.subjectKeyword || '') === subjectKeywordDraft
                    && (previous.recipientKeyword || '') === recipientKeywordDraft
                ) {
                    return previous;
                }
                return {
                    ...previous,
                    subjectKeyword: subjectKeywordDraft,
                    recipientKeyword: recipientKeywordDraft,
                    page: 1,
                };
            });
        }, 350);

        return () => window.clearTimeout(timer);
    }, [recipientKeywordDraft, subjectKeywordDraft]);

    const updateFilter = <K extends keyof ReplyAuditFilters>(key: K, value: ReplyAuditFilters[K]) => {
        setFilters(previous => ({
            ...previous,
            [key]: value,
            page: key === 'page' ? value as number : 1,
        }));
    };

    const resetFilters = () => {
        const range = getDefaultDateRange();
        setSubjectKeywordDraft('');
        setRecipientKeywordDraft('');
        setFilters({
            dateFrom: range.dateFrom,
            dateTo: range.dateTo,
            page: 1,
            pageSize: PAGE_SIZE,
        });
    };

    const totalPages = messages?.totalPages || 1;
    const currentPage = messages?.page || filters.page || 1;

    return (
        <div className="dp settings-audit">
            <DataPageTop
                title="回复审计"
                meta={`${filters.dateFrom || '-'} 至 ${filters.dateTo || '-'}`}
                tools={(
                    <button
                        type="button"
                        className="dp-tool"
                        onClick={() => setFilters(previous => ({ ...previous }))}
                        disabled={loading}
                    >
                        <RefreshCw size={14} />
                        刷新
                    </button>
                )}
            />

            <p className="audit-lede">统一查看系统发送、外部客户端发送和未知来源的发送明细。</p>

            <section className="audit-filters" aria-label="回复审计筛选">
                <div className="audit-filter">
                    <span className="audit-filter-label">发送时间</span>
                    <DateRangePicker
                        startDate={filters.dateFrom || ''}
                        endDate={filters.dateTo || ''}
                        onChange={(dateFrom, dateTo) => {
                            setFilters(previous => ({ ...previous, dateFrom, dateTo, page: 1 }));
                        }}
                    />
                </div>
                <label className="audit-filter">
                    <span className="audit-filter-label">业务线</span>
                    <select
                        className="sp-select"
                        value={filters.accountCode || ''}
                        onChange={event => updateFilter('accountCode', event.target.value)}
                    >
                        <option value="">全部业务线</option>
                        {accounts.map(account => (
                            <option key={account.id} value={account.externalCode}>
                                {account.externalCode || account.email}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="audit-filter">
                    <span className="audit-filter-label">发送人</span>
                    <select
                        className="sp-select"
                        value={filters.senderUserId || ''}
                        onChange={event => updateFilter('senderUserId', event.target.value)}
                    >
                        <option value="">全部发送人</option>
                        {senders.map(sender => (
                            <option key={sender.id} value={sender.id}>
                                {sender.displayName || sender.username}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="audit-filter">
                    <span className="audit-filter-label">来源</span>
                    <select
                        className="sp-select"
                        value={filters.source || ''}
                        onChange={event => updateFilter('source', event.target.value as ReplyAuditSource | '')}
                    >
                        <option value="">全部来源</option>
                        <option value="system">系统发送</option>
                        <option value="external_client">外部客户端</option>
                        <option value="unknown">未知来源</option>
                    </select>
                </label>
                <label className="audit-filter">
                    <span className="audit-filter-label">动作</span>
                    <select
                        className="sp-select"
                        value={filters.messageType || ''}
                        onChange={event => updateFilter('messageType', event.target.value as ReplyAuditMessageType | '')}
                    >
                        <option value="">全部动作</option>
                        <option value="reply">回复</option>
                        <option value="forward">转发</option>
                        <option value="direct_send">主动发送</option>
                        <option value="unknown">待核对记录</option>
                    </select>
                </label>
                <label className="audit-filter is-search">
                    <span className="audit-filter-label">主题</span>
                    <input
                        type="text"
                        className="sp-input"
                        placeholder="主题关键词"
                        value={subjectKeywordDraft}
                        onChange={event => setSubjectKeywordDraft(event.target.value)}
                    />
                </label>
                <label className="audit-filter is-search">
                    <span className="audit-filter-label">收件人</span>
                    <input
                        type="text"
                        className="sp-input"
                        placeholder="收件人关键词"
                        value={recipientKeywordDraft}
                        onChange={event => setRecipientKeywordDraft(event.target.value)}
                    />
                </label>
                <button type="button" className="sp-btn is-ghost" onClick={resetFilters}>
                    重置
                </button>
            </section>

            {error && (
                <div className="sp-notice is-error" role="alert">
                    <AlertCircle size={16} />
                    {error}
                </div>
            )}

            <div aria-label="回复审计总览" role="region">
                <KpiRow
                    items={[
                        { key: 'total', label: '总发送量', value: formatCount(summary?.total || 0) },
                        { key: 'system', label: '系统发送', value: formatCount(summary?.systemCount || 0) },
                        { key: 'external', label: '外部客户端', value: formatCount(summary?.externalClientCount || 0) },
                        {
                            key: 'unknown',
                            label: '未知来源',
                            value: <span className={(summary?.unknownCount || 0) > 0 ? 'audit-warn' : undefined}>{formatCount(summary?.unknownCount || 0)}</span>,
                        },
                    ]}
                />
            </div>

            <div className="dp-cols is-even audit-ranks">
                <section className="dp-section">
                    <SectionLabel title="按用户" />
                    <RankList
                        items={(summary?.userRanking || []).map(item => ({ key: String(item.senderUserId), label: item.senderName, value: item.count }))}
                    />
                    {summary && summary.userRanking.length === 0 && <p className="dp-empty">暂无数据</p>}
                </section>
                <section className="dp-section">
                    <SectionLabel title="按业务线" />
                    <RankList
                        items={(summary?.accountRanking || []).map(item => ({ key: item.accountCode, label: item.accountCode, value: item.count }))}
                    />
                    {summary && summary.accountRanking.length === 0 && <p className="dp-empty">暂无数据</p>}
                </section>
                <section className="dp-section">
                    <SectionLabel title="按动作类型" />
                    <RankList
                        items={(summary?.messageTypeDistribution || []).map(item => ({ key: item.messageType, label: MESSAGE_TYPE_LABELS[item.messageType], value: item.count }))}
                    />
                    {summary && summary.messageTypeDistribution.length === 0 && <p className="dp-empty">暂无数据</p>}
                </section>
            </div>

            <section className="dp-section audit-detail">
                <SectionLabel
                    title="发送明细"
                    meta={(
                        <span className="audit-pager">
                            <span>{loading ? '加载中...' : `共 ${formatCount(messages?.total || 0)} 封`}</span>
                            <button
                                type="button"
                                className="sp-icon-btn"
                                onClick={() => updateFilter('page', Math.max(1, currentPage - 1))}
                                disabled={currentPage <= 1 || loading}
                                aria-label="上一页"
                            >
                                <ChevronLeft size={16} />
                            </button>
                            <span>{currentPage} / {totalPages}</span>
                            <button
                                type="button"
                                className="sp-icon-btn"
                                onClick={() => updateFilter('page', Math.min(totalPages, currentPage + 1))}
                                disabled={currentPage >= totalPages || loading}
                                aria-label="下一页"
                            >
                                <ChevronRight size={16} />
                            </button>
                        </span>
                    )}
                />

                <div className="audit-table-scroll">
                    <table className="dp-table audit-table">
                        <thead>
                            <tr>
                                <th>发送时间</th>
                                <th>发送人</th>
                                <th>来源</th>
                                <th>动作</th>
                                <th>业务线</th>
                                <th>收件人</th>
                                <th>邮件主题</th>
                                <th>原始来信</th>
                                <th>详情</th>
                            </tr>
                        </thead>
                        <tbody>
                            {(messages?.items || []).map(message => (
                                <tr key={message.id}>
                                    <td>{formatDateTime(message.effectiveSentAt)}</td>
                                    <td>{getSenderName(message)}</td>
                                    <td>
                                        <StatusDot tone={SOURCE_TONES[message.source]}>{SOURCE_LABELS[message.source]}</StatusDot>
                                    </td>
                                    <td>{MESSAGE_TYPE_LABELS[message.messageType]}</td>
                                    <td>{message.accountCode}</td>
                                    <td className="audit-trunc" title={message.to}>{message.to || '-'}</td>
                                    <td className="audit-trunc" title={message.subject}>{message.subject}</td>
                                    <td className="audit-trunc" title={message.replyToSubject || ''}>
                                        {message.replyToSubject || '-'}
                                    </td>
                                    <td>
                                        <button
                                            type="button"
                                            className="dp-link"
                                            onClick={() => onNavigateEmail(message.detailTargetEmailId, message.detailTargetAccountId)}
                                        >
                                            <ExternalLink size={13} />
                                            查看
                                        </button>
                                    </td>
                                </tr>
                            ))}
                            {!loading && (messages?.items || []).length === 0 && (
                                <tr>
                                    <td colSpan={9} className="audit-empty-row">暂无发送记录</td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </section>
        </div>
    );
}
