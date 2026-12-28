import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, CheckCircle2, Info, Loader2, Save, Search } from 'lucide-react';
import {
    api,
    type AnalyticsScopeAccount,
    type AnalyticsScopesOverview,
} from '../api/client';
import './AnalyticsScopeSection.css';

interface AnalyticsScopeSectionProps {
    refreshKey?: number;
}

function accountBaseLabel(account: AnalyticsScopeAccount): string {
    return account.externalCode || account.email.split('@')[0] || `#${account.id}`;
}

function sameSortedIds(left: number[], right: number[]): boolean {
    if (left.length !== right.length) return false;
    const a = [...left].sort((x, y) => x - y);
    const b = [...right].sort((x, y) => x - y);
    return a.every((val, idx) => val === b[idx]);
}

function toggleId(list: number[], id: number): number[] {
    return list.includes(id)
        ? list.filter(item => item !== id)
        : [...list, id].sort((a, b) => a - b);
}

export default function AnalyticsScopeSection({ refreshKey = 0 }: AnalyticsScopeSectionProps) {
    const [overview, setOverview] = useState<AnalyticsScopesOverview | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [groupDrafts, setGroupDrafts] = useState<Record<number, number[]>>({});
    const [userDrafts, setUserDrafts] = useState<Record<number, number[]>>({});
    const [savingKey, setSavingKey] = useState<string | null>(null);
    const [userSearch, setUserSearch] = useState('');
    const [groupFilter, setGroupFilter] = useState<string>('all');
    const overviewRef = useRef<AnalyticsScopesOverview | null>(null);
    const abortRef = useRef<AbortController | null>(null);

    const loadOverview = useCallback(async (options?: { preserveDirtyExcept?: { groupId?: number; userId?: number } }) => {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        setLoading(true);
        setError(null);
        try {
            const data = await api.getAnalyticsScopes({ signal: controller.signal });
            if (controller.signal.aborted) return;
            const prevOverview = overviewRef.current;
            overviewRef.current = data;
            setOverview(data);

            const preserve = options?.preserveDirtyExcept;
            const prevGroupById = new Map((prevOverview?.groups || []).map(g => [g.id, g.accountIds]));
            const prevUserById = new Map((prevOverview?.users || []).map(u => [u.id, u.directAccountIds]));

            setGroupDrafts(prevDrafts => {
                const nextGroups: Record<number, number[]> = {};
                for (const g of data.groups) {
                    const prevServer = prevGroupById.get(g.id);
                    const prevDraft = prevDrafts[g.id];
                    const keepDirty = Boolean(
                        preserve
                        && preserve.groupId !== g.id
                        && prevServer
                        && prevDraft
                        && !sameSortedIds(prevDraft, prevServer)
                    );
                    nextGroups[g.id] = keepDirty ? [...prevDraft] : [...g.accountIds];
                }
                return nextGroups;
            });

            setUserDrafts(prevDrafts => {
                const nextUsers: Record<number, number[]> = {};
                for (const u of data.users) {
                    const prevServer = prevUserById.get(u.id);
                    const prevDraft = prevDrafts[u.id];
                    const keepDirty = Boolean(
                        preserve
                        && preserve.userId !== u.id
                        && prevServer
                        && prevDraft
                        && !sameSortedIds(prevDraft, prevServer)
                    );
                    nextUsers[u.id] = keepDirty ? [...prevDraft] : [...u.directAccountIds];
                }
                return nextUsers;
            });
        } catch (err) {
            if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
            setError(err instanceof Error ? err.message : '加载报表业务线权限失败');
        } finally {
            if (!controller.signal.aborted) setLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadOverview();
        return () => {
            abortRef.current?.abort();
        };
    }, [loadOverview, refreshKey]);

    const accounts = useMemo(() => overview?.accounts || [], [overview]);
    const allAccountIds = useMemo(() => accounts.map(a => a.id), [accounts]);

    const filteredUsers = useMemo(() => {
        const users = overview?.users || [];
        const keyword = userSearch.trim().toLowerCase();
        return users.filter(u => {
            if (groupFilter !== 'all') {
                if (groupFilter === 'ungrouped') {
                    if (u.primaryGroupId !== null) return false;
                } else if (String(u.primaryGroupId) !== groupFilter) {
                    return false;
                }
            }
            if (!keyword) return true;
            return u.displayName.toLowerCase().includes(keyword)
                || u.username.toLowerCase().includes(keyword)
                || (u.employeeId || '').toLowerCase().includes(keyword)
                || (u.primaryGroupName || '').toLowerCase().includes(keyword);
        });
    }, [overview, userSearch, groupFilter]);

    const saveGroup = async (groupId: number, groupName: string) => {
        const accountIds = groupDrafts[groupId] || [];
        setSavingKey(`group:${groupId}`);
        setError(null);
        setNotice(null);
        try {
            await api.updateGroupAnalyticsScopes(groupId, accountIds);
            setNotice(`已更新「${groupName}」的报表业务线权限（共 ${accountIds.length} 条业务线）`);
            await loadOverview({ preserveDirtyExcept: { groupId } });
        } catch (err) {
            setError(err instanceof Error ? err.message : '保存分组业务线权限失败');
        } finally {
            setSavingKey(null);
        }
    };

    const saveUser = async (userId: number, displayName: string) => {
        const accountIds = userDrafts[userId] || [];
        setSavingKey(`user:${userId}`);
        setError(null);
        setNotice(null);
        try {
            await api.updateUserAnalyticsScopes(userId, accountIds);
            setNotice(`已更新「${displayName}」的个人补充业务线权限`);
            await loadOverview({ preserveDirtyExcept: { userId } });
        } catch (err) {
            setError(err instanceof Error ? err.message : '保存个人业务线权限失败');
        } finally {
            setSavingKey(null);
        }
    };

    return (
        <section className="analytics-scope-section" aria-label="报表业务线权限">
            <p className="analytics-scope-intro">
                <Info size={14} aria-hidden="true" />
                <span>超级管理员默认拥有全部业务线权限；普通成员仅可查看所属分组或个人额外勾选的业务线报表、分享页、工单统计、争议日志、回复审计及 AI 对话数据。</span>
            </p>

            {error && <div className="error-message" role="alert"><AlertCircle size={14} aria-hidden="true" />{error}</div>}
            {notice && <div className="success-message" role="status"><CheckCircle2 size={14} aria-hidden="true" />{notice}</div>}

            {loading && !overview ? (
                <div className="analytics-scope-loading"><Loader2 size={15} className="spinning" /> 加载业务线授权配置…</div>
            ) : (
                <>
                    <div className="analytics-scope-block">
                        <div className="analytics-scope-block-head">
                            <div className="analytics-scope-block-title">
                                <strong>按人员分组授权</strong>
                                <span>组内成员自动继承所勾选的业务线</span>
                            </div>
                        </div>
                        <div className="analytics-scope-table-wrap">
                            <table className="analytics-scope-table">
                                <thead>
                                    <tr>
                                        <th className="col-entity">分组</th>
                                        <th>允许查看的业务线</th>
                                        <th className="col-actions is-right">操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {(overview?.groups || []).map(group => {
                                        const draft = groupDrafts[group.id] || [];
                                        const dirty = !sameSortedIds(draft, group.accountIds);
                                        const busy = savingKey === `group:${group.id}`;
                                        const allSelected = accounts.length > 0 && draft.length === accounts.length;
                                        return (
                                            <tr key={group.id} className={dirty ? 'is-dirty' : undefined}>
                                                <td className="analytics-scope-entity">
                                                    <strong>{group.name}</strong>
                                                    <small>{group.memberCount} 人 · 已选 {draft.length}/{accounts.length}</small>
                                                </td>
                                                <td>
                                                    <div className="analytics-scope-chips">
                                                        {accounts.map(account => {
                                                            const checked = draft.includes(account.id);
                                                            const tooltip = account.isActive
                                                                ? account.email
                                                                : `${account.email}（已暂停同步，历史报表仍可授权查看）`;
                                                            return (
                                                                <label
                                                                    key={account.id}
                                                                    className={`analytics-scope-chip${checked ? ' is-checked' : ''}${!account.isActive ? ' is-paused' : ''}`}
                                                                    title={tooltip}
                                                                >
                                                                    <input
                                                                        type="checkbox"
                                                                        className="analytics-scope-checkbox"
                                                                        checked={checked}
                                                                        disabled={busy}
                                                                        onChange={() => setGroupDrafts(prev => ({
                                                                            ...prev,
                                                                            [group.id]: toggleId(prev[group.id] || [], account.id),
                                                                        }))}
                                                                    />
                                                                    <span className="analytics-scope-check" aria-hidden="true">
                                                                        {checked && <Check size={11} strokeWidth={2.5} />}
                                                                    </span>
                                                                    <span>{accountBaseLabel(account)}</span>
                                                                    {!account.isActive && <em className="analytics-scope-paused">暂停</em>}
                                                                </label>
                                                            );
                                                        })}
                                                    </div>
                                                </td>
                                                <td className="is-right">
                                                    <div className="analytics-scope-actions">
                                                        <button
                                                            type="button"
                                                            className="analytics-scope-link"
                                                            disabled={busy}
                                                            onClick={() => setGroupDrafts(prev => ({
                                                                ...prev,
                                                                [group.id]: allSelected ? [] : [...allAccountIds],
                                                            }))}
                                                        >
                                                            {allSelected ? '清空' : '全选'}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className={`analytics-scope-save${dirty ? ' is-dirty' : ''}`}
                                                            disabled={!dirty || busy}
                                                            onClick={() => void saveGroup(group.id, group.name)}
                                                        >
                                                            {busy ? <Loader2 size={13} className="spinning" /> : <Save size={13} />}
                                                            保存
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    <div className="analytics-scope-block">
                        <div className="analytics-scope-block-head">
                            <div className="analytics-scope-block-title">
                                <strong>按个人单独补充授权</strong>
                                <span className="analytics-scope-legend">
                                    <i className="legend-dot is-inherited" aria-hidden="true" />分组继承
                                    <i className="legend-dot is-direct" aria-hidden="true" />个人额外授权
                                    <span className="legend-note">（员工停用时自动清理）</span>
                                </span>
                            </div>
                            <div className="analytics-scope-controls">
                                <div className="analytics-scope-filters" role="group" aria-label="按分组筛选成员">
                                    <button
                                        type="button"
                                        className={`analytics-scope-filter${groupFilter === 'all' ? ' is-active' : ''}`}
                                        onClick={() => setGroupFilter('all')}
                                    >
                                        全部 {overview?.users.length || 0}
                                    </button>
                                    {(overview?.groups || []).map(group => (
                                        <button
                                            key={group.id}
                                            type="button"
                                            className={`analytics-scope-filter${groupFilter === String(group.id) ? ' is-active' : ''}`}
                                            onClick={() => setGroupFilter(String(group.id))}
                                        >
                                            {group.name}
                                        </button>
                                    ))}
                                </div>
                                <label className="analytics-scope-search">
                                    <Search size={14} aria-hidden="true" />
                                    <input
                                        type="text"
                                        value={userSearch}
                                        onChange={e => setUserSearch(e.target.value)}
                                        placeholder="搜索姓名、账号或工号"
                                        aria-label="搜索成员业务线授权"
                                    />
                                </label>
                            </div>
                        </div>
                        <div className="analytics-scope-table-wrap">
                            <table className="analytics-scope-table">
                                <thead>
                                    <tr>
                                        <th className="col-entity">成员</th>
                                        <th>有效业务线（点击未继承项可额外授权）</th>
                                        <th className="col-actions is-right">操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {filteredUsers.length === 0 ? (
                                        <tr>
                                            <td colSpan={3} className="analytics-scope-empty">没有符合条件的成员</td>
                                        </tr>
                                    ) : filteredUsers.map(user => {
                                        const draft = userDrafts[user.id] || [];
                                        const dirty = !sameSortedIds(draft, user.directAccountIds);
                                        const busy = savingKey === `user:${user.id}`;
                                        const effectiveCount = new Set([...user.inheritedAccountIds, ...draft]).size;
                                        return (
                                            <tr key={user.id} className={dirty ? 'is-dirty' : undefined}>
                                                <td className="analytics-scope-entity">
                                                    <strong>{user.displayName}</strong>
                                                    <small>
                                                        {user.username}
                                                        {user.primaryGroupName ? ` · ${user.primaryGroupName}` : ' · 未分组'}
                                                        {` · ${effectiveCount}/${accounts.length}`}
                                                    </small>
                                                </td>
                                                <td>
                                                    <div className="analytics-scope-chips">
                                                        {accounts.map(account => {
                                                            const directChecked = draft.includes(account.id);
                                                            const inherited = user.inheritedAccountIds.includes(account.id);
                                                            const lockedInherited = inherited && !directChecked;
                                                            const tooltip = lockedInherited
                                                                ? `${account.email}（已通过所属分组继承）`
                                                                : account.isActive
                                                                    ? account.email
                                                                    : `${account.email}（已暂停同步，历史报表仍可授权查看）`;
                                                            return (
                                                                <label
                                                                    key={account.id}
                                                                    className={`analytics-scope-chip${directChecked ? ' is-checked' : ''}${lockedInherited ? ' is-inherited' : ''}${!account.isActive ? ' is-paused' : ''}`}
                                                                    title={tooltip}
                                                                >
                                                                    <input
                                                                        type="checkbox"
                                                                        className="analytics-scope-checkbox"
                                                                        checked={directChecked || lockedInherited}
                                                                        disabled={busy || lockedInherited}
                                                                        onChange={() => setUserDrafts(prev => ({
                                                                            ...prev,
                                                                            [user.id]: toggleId(prev[user.id] || [], account.id),
                                                                        }))}
                                                                    />
                                                                    <span className="analytics-scope-check" aria-hidden="true">
                                                                        {(directChecked || lockedInherited) && <Check size={11} strokeWidth={2.5} />}
                                                                    </span>
                                                                    <span>{accountBaseLabel(account)}</span>
                                                                    {!account.isActive && <em className="analytics-scope-paused">暂停</em>}
                                                                </label>
                                                            );
                                                        })}
                                                    </div>
                                                </td>
                                                <td className="is-right">
                                                    <div className="analytics-scope-actions">
                                                        <button
                                                            type="button"
                                                            className={`analytics-scope-save${dirty ? ' is-dirty' : ''}`}
                                                            disabled={!dirty || busy}
                                                            onClick={() => void saveUser(user.id, user.displayName)}
                                                        >
                                                            {busy ? <Loader2 size={13} className="spinning" /> : <Save size={13} />}
                                                            保存
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </>
            )}
        </section>
    );
}
