import {groupKindLabel} from './userManagement/groupLabels';
import { PeopleList } from './userManagement/PeopleList';
import { AuthorizationAudit } from './userManagement/AuthorizationAudit';
import { AccountModal, SelectWrap, type AccountModalMode } from './userManagement/AccountModal';
import { loadMemberships } from './userManagement/members';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    AlertCircle,
    Ban,
    Check,
    CheckCircle2,
    ChevronLeft,
    Edit2,
    GitMerge,
    Info,
    Key,
    Lock,
    Plus,
    RefreshCw,
    ShieldCheck,
    Users,
} from 'lucide-react';
import {
    api,
    type EffectivePermissionSummary,
    type AdditionalSupportAccess,
    type PermissionCatalogItem,
    type PersonnelAuthorizationAuditLog,
    type PersonnelGroup,
    type PersonnelGroupPosition,
    type PersonnelOverrideEffect,
    type PermissionKey,
    type UserInfo,
} from '../api/client';
import { useAuthorization } from '../auth/authorization';
import {
    PERMISSION_CATEGORY_LABELS,
    permissionDescription,
    permissionLabel,
} from './personnelPermissionPresentation';
import AnalyticsScopeSection from './AnalyticsScopeSection';
import './UserManagement.css';

type UserTab = 'people' | 'groups' | 'analyticsScopes' | 'audit';

type OverrideChoice = PersonnelOverrideEffect;

const KNOWLEDGE_OVERRIDE_KEY: PermissionKey = 'knowledge:chat:use';

const OVERRIDE_CHOICES: Array<{ value: OverrideChoice; label: string }> = [
    { value: 'inherit', label: '跟随分组' },
    { value: 'grant', label: '单独开' },
    { value: 'deny', label: '单独关' },
];

type PermissionView = 'base' | 'leaderExtra';
const POSITION_LABELS: Record<string, string> = {
    member: '组员',
    leader: '组长',
};

const SYSTEM_GROUP_DESCRIPTIONS: Record<string, string> = {
    customer_service: '客服人员的默认工作分组，可分别配置组员权限和组长额外权限。',
    support: '支持人员使用的固定分组，组内所有人员共享同一套权限。',
    operations: '运营人员使用的固定分组，组内所有人员共享同一套权限。',
};

function positionLabel(position?: string | null) {
    return position ? POSITION_LABELS[position] || position : '-';
}

function getGroupGrantKeys(group: PersonnelGroup, tier: 'base' | 'leader_extra') {
    return group.permissions.filter(permission => permission.tier === tier).map(permission => permission.key);
}

function getDepartmentFallbackLabel(user: UserInfo) {
    if (user.role === 'superadmin') return '管理员';
    if (user.department === 'operations') return '运营组';
    if (user.department === 'support') return '支持组';
    return '客服组';
}

function samePermissionSet(left: PermissionKey[], right: PermissionKey[]) {
    if (left.length !== right.length) return false;
    const rightSet = new Set(right);
    return left.every(key => rightSet.has(key));
}

function diffPermissionSet(before: PermissionKey[], after: PermissionKey[]) {
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    return {
        added: after.filter(key => !beforeSet.has(key)),
        removed: before.filter(key => !afterSet.has(key)),
    };
}

function categoryState(items: PermissionCatalogItem[], selectedKeys: PermissionKey[]) {
    const selected = items.filter(item => selectedKeys.includes(item.key)).length;
    if (selected === 0) return { selected, label: '全选', nextChecked: true };
    if (selected === items.length) return { selected, label: '清空', nextChecked: false };
    return { selected, label: '补全', nextChecked: true };
}

export default function UserManagement() {
    const { hasPermission, user: currentAuthUser } = useAuthorization();
    const canManageAdminRole = currentAuthUser?.canManageAdminRole === true;
    const canManageAccount = hasPermission('personnel:account:manage');
    const canManageMembership = hasPermission('personnel:membership:manage');
    const canManageAdditionalSupportAccess = canManageMembership;
    const canManagePolicy = hasPermission('personnel:policy:manage');
    const isRootUser = currentAuthUser?.authorization?.isRoot === true;
    const canManageAnalyticsScopes = isRootUser && canManagePolicy;
    const canViewEffective = hasPermission('personnel:effective-access:view');
    const canViewAudit = hasPermission('personnel:audit:view');

    const [activeTab, setActiveTab] = useState<UserTab>('people');
    const [analyticsScopeRefreshKey, setAnalyticsScopeRefreshKey] = useState(0);
    const [users, setUsers] = useState<UserInfo[]>([]);
    const [groups, setGroups] = useState<PersonnelGroup[]>([]);
    const [catalog, setCatalog] = useState<PermissionCatalogItem[]>([]);
    const [membersByUserId, setMembersByUserId] = useState<Map<number, {
        group: PersonnelGroup;
        position: PersonnelGroupPosition | null;
        allowEmailAssignment: boolean;
        authorizationVersion: string | null;
    }>>(new Map());
    const [additionalAccessesByUserId, setAdditionalAccessesByUserId] = useState<Map<number, AdditionalSupportAccess>>(new Map());
    const [additionalAuthorizationVersion, setAdditionalAuthorizationVersion] = useState('0');
    const [savingEmailAssignment, setSavingEmailAssignment] = useState(false);
    const [auditLogs, setAuditLogs] = useState<PersonnelAuthorizationAuditLog[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [peopleSearch, setPeopleSearch] = useState('');
    const [peopleGroupFilter, setPeopleGroupFilter] = useState('all');
    const [selectedPersonId, setSelectedPersonId] = useState<number | null>(null);
    const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
    const [identityDraft, setIdentityDraft] = useState<{ groupId: string; position: PersonnelGroupPosition }>({ groupId: '', position: 'member' });
    const [personEffective, setPersonEffective] = useState<EffectivePermissionSummary | null>(null);
    const [personEffectiveVersion, setPersonEffectiveVersion] = useState(0);
    const [showAllPermissions, setShowAllPermissions] = useState(false);
    const [savingOverride, setSavingOverride] = useState(false);

    const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
    const selectedGroup = groups.find(group => group.id === selectedGroupId) || groups[0] || null;

    const [accountModalMode, setAccountModalMode] = useState<AccountModalMode | null>(null);
    const [selectedUser, setSelectedUser] = useState<UserInfo | null>(null);
    const [targetUserId, setTargetUserId] = useState<number | ''>('');
    const [accountForm, setAccountForm] = useState({
        username: '',
        password: '',
        displayName: '',
        role: 'agent',
        groupId: '',
        position: 'member' as PersonnelGroupPosition,
    });
    const [submitting, setSubmitting] = useState(false);

    const [groupFormOpen, setGroupFormOpen] = useState(false);
    const [groupForm, setGroupForm] = useState({ name: '', description: '' });
    const [permissionDraft, setPermissionDraft] = useState<{ base: PermissionKey[]; leaderExtra: PermissionKey[] }>({ base: [], leaderExtra: [] });
    const [permissionView, setPermissionView] = useState<PermissionView>('base');
    const [savingPermissions, setSavingPermissions] = useState(false);

    const customerServiceGroups = useMemo(
        () => groups.filter(group => group.kind === 'customer_service' && group.isActive),
        [groups]
    );

    const grantableCatalog = useMemo(
        () => catalog.filter(permission => !permission.rootOnly),
        [catalog]
    );

    const catalogByKey = useMemo(
        () => new Map(catalog.map(permission => [permission.key, permission])),
        [catalog]
    );

    const filteredUsers = useMemo(() => {
        const keyword = peopleSearch.trim().toLowerCase();
        return users.filter(user => {
            const membership = membersByUserId.get(user.id);
            const groupFilterMatches = peopleGroupFilter === 'all'
                || (peopleGroupFilter === 'superadmin' && user.role === 'superadmin')
                || (peopleGroupFilter === 'disabled' && user.isActive === false)
                || membership?.group.id === peopleGroupFilter
                || (!membership && peopleGroupFilter === `department:${user.department || 'agent'}`);
            if (!groupFilterMatches) return false;
            if (!keyword) return true;
            return [
                user.displayName,
                user.username,
                user.employeeId,
                membership?.group.name,
                getDepartmentFallbackLabel(user),
            ].some(value => String(value || '').toLowerCase().includes(keyword));
        });
    }, [membersByUserId, peopleGroupFilter, peopleSearch, users]);

    const filterChips = useMemo(() => {
        const chips: Array<{ id: string; label: string; count: number }> = [
            { id: 'all', label: '全部', count: users.length },
            { id: 'superadmin', label: '管理员', count: users.filter(user => user.role === 'superadmin').length },
        ];
        if (groups.length > 0) {
            for (const group of groups) {
                chips.push({
                    id: group.id,
                    label: group.name,
                    count: users.filter(user => membersByUserId.get(user.id)?.group.id === group.id).length,
                });
            }
        } else {
            for (const [id, label] of [['agent', '客服组'], ['support', '支持组'], ['operations', '运营组']]) {
                chips.push({
                    id: `department:${id}`,
                    label,
                    count: users.filter(user => user.role !== 'superadmin' && (user.department || 'agent') === id).length,
                });
            }
        }
        chips.push({ id: 'disabled', label: '已停用', count: users.filter(user => user.isActive === false).length });
        return chips;
    }, [groups, membersByUserId, users]);

    const selectedPerson = useMemo(
        () => users.find(user => user.id === selectedPersonId) || null,
        [selectedPersonId, users]
    );

    const originalBaseKeys = useMemo(
        () => selectedGroup ? getGroupGrantKeys(selectedGroup, 'base') : [],
        [selectedGroup]
    );

    const originalLeaderExtraKeys = useMemo(
        () => selectedGroup ? getGroupGrantKeys(selectedGroup, 'leader_extra') : [],
        [selectedGroup]
    );

    const permissionDiff = useMemo(() => ({
        base: diffPermissionSet(originalBaseKeys, permissionDraft.base),
        leaderExtra: diffPermissionSet(originalLeaderExtraKeys, permissionDraft.leaderExtra),
    }), [originalBaseKeys, originalLeaderExtraKeys, permissionDraft.base, permissionDraft.leaderExtra]);

    const permissionDraftChanged = !samePermissionSet(originalBaseKeys, permissionDraft.base)
        || !samePermissionSet(originalLeaderExtraKeys, permissionDraft.leaderExtra);

    const leaderEffectiveKeys = useMemo(
        () => [...new Set([...permissionDraft.base, ...permissionDraft.leaderExtra])],
        [permissionDraft.base, permissionDraft.leaderExtra]
    );

    const selectedGroupCanEditMeta = selectedGroup ? !selectedGroup.isSystem && selectedGroup.kind === 'customer_service' : false;
    const selectedGroupCanToggleActive = selectedGroupCanEditMeta && selectedGroup?.isDefaultCustomerService !== true;

    const requestVersion = useRef(0);
    const loadPolicyData = useCallback(async () => {
        const version = ++requestVersion.current;
        if (!canManagePolicy && !canManageMembership && !canManageAccount && !canViewEffective && !canViewAudit) return { groups: [] as PersonnelGroup[] };
        const needsGroups = canManagePolicy || canManageMembership || canManageAccount || canViewEffective;
        const needsAdditionalAccesses = canManageMembership || canManageAccount || canViewEffective;
        const [catalogRes, groupsRes, additionalAccessesRes, snapshot] = await Promise.all([
            api.getPermissionCatalog(),
            needsGroups ? api.getPersonnelGroups() : Promise.resolve({ groups: [] }),
            needsAdditionalAccesses
                ? api.getAdditionalSupportAccesses()
                : Promise.resolve({ accesses: [], authorizationVersion: '0' }),
            canManagePolicy || canManageMembership || canManageAccount ? api.getMemberSnapshot() : Promise.resolve(null),
        ]);
        const memberships = (canManagePolicy || canManageMembership || canManageAccount)
            ? await loadMemberships(groupsRes.groups,snapshot) : new Map();
        if (version !== requestVersion.current) return groupsRes;
        setMembersByUserId(memberships);
        setCatalog(catalogRes.catalog);
        setGroups(groupsRes.groups);
        setAdditionalAuthorizationVersion(additionalAccessesRes.authorizationVersion);
        setAdditionalAccessesByUserId(new Map(additionalAccessesRes.accesses.map(access => [access.userId, access])));
        if (groupsRes.groups.length > 0) {
            setSelectedGroupId(current => current || groupsRes.groups[0].id);
        }

        return groupsRes;
    }, [canManageAccount, canManageMembership, canManagePolicy, canViewAudit, canViewEffective]);

    const loadVersion = useRef(0);
    const loadData = useCallback(async () => {
        const version = ++loadVersion.current;
        setLoading(true);
        setError('');
        try {
            const [usersRes] = await Promise.all([
                api.getUsers(),
                loadPolicyData(),
            ]);
            if (version !== loadVersion.current) return;
            setUsers(usersRes.users);
            if (canViewAudit) {
                const audit = await api.getPersonnelAuthorizationAudit({ page: 1, limit: 20 });
                if (version === loadVersion.current) setAuditLogs(audit.logs);
            }
        } catch (err) {
            if (version === loadVersion.current) setError(err instanceof Error ? err.message : '加载人员数据失败');
        } finally {
            if (version === loadVersion.current) setLoading(false);
        }
    }, [canViewAudit, loadPolicyData]);

    useEffect(() => {
        void loadData();
    }, [loadData]);

    useEffect(() => {
        if (!selectedGroup) return;
        setPermissionDraft({
            base: getGroupGrantKeys(selectedGroup, 'base'),
            leaderExtra: getGroupGrantKeys(selectedGroup, 'leader_extra'),
        });
        setPermissionView('base');
    }, [selectedGroup]);

    const userMembership = (user: UserInfo) => membersByUserId.get(user.id) || null;

    useEffect(() => {
        if (!selectedPerson) return;
        const membership = membersByUserId.get(selectedPerson.id);
        setIdentityDraft({
            groupId: membership?.group.id || '',
            position: membership?.position === 'leader' ? 'leader' : 'member',
        });
    }, [membersByUserId, selectedPerson]);

    useEffect(() => {
        setShowAllPermissions(false);
    }, [selectedPersonId]);

    useEffect(() => {
        if (selectedPersonId === null || !canViewEffective) {
            setPersonEffective(null);
            return;
        }
        let cancelled = false;
        setPersonEffective(null);
        api.getUserEffectivePermissions(selectedPersonId)
            .then(response => {
                if (cancelled) return;
                setPersonEffective({ ...response.authorization, additionalGroups: response.authorization.additionalGroups || [] });
            })
            .catch(err => {
                if (!cancelled) setError(err instanceof Error ? err.message : '获取有效权限失败');
            });
        return () => { cancelled = true; };
    }, [canViewEffective, personEffectiveVersion, selectedPersonId]);

    const openCreateUser = () => {
        const defaultGroup = customerServiceGroups[0] || groups.find(group => group.isActive && group.kind !== 'customer_service') || null;
        setAccountModalMode('create');
        setSelectedUser(null);
        setTargetUserId('');
        setAccountForm({
            username: '',
            password: '',
            displayName: '',
            role: 'agent',
            groupId: defaultGroup?.id || '',
            position: 'member',
        });
        setError('');
    };

    const openEditUser = (user: UserInfo, presetRole?: 'agent' | 'superadmin') => {
        const membership = userMembership(user);
        setAccountModalMode('edit');
        setSelectedUser(user);
        setTargetUserId('');
        setAccountForm({
            username: user.username,
            password: '',
            displayName: user.displayName,
            role: presetRole || (user.role === 'superadmin' ? 'superadmin' : 'agent'),
            groupId: membership?.group.id || customerServiceGroups[0]?.id || '',
            position: membership?.position === 'leader' ? 'leader' : 'member',
        });
        setError('');
    };

    const openResetPassword = (user: UserInfo) => {
        setAccountModalMode('reset');
        setSelectedUser(user);
        setAccountForm(prev => ({ ...prev, password: '' }));
        setError('');
    };

    const openMergeUser = (user: UserInfo) => {
        setAccountModalMode('merge');
        setSelectedUser(user);
        setTargetUserId('');
        setError('');
    };

    const closeModal = () => {
        setAccountModalMode(null);
        setSelectedUser(null);
        setTargetUserId('');
        setSubmitting(false);
    };

    const handleDisableUser = async (user: UserInfo) => {
        if (!confirm(`确定要停用用户 "${user.displayName}" 吗？`)) return;
        try {
            await api.deleteUser(user.id);
            setNotice('用户已停用');
            await loadData();
        } catch (err) {
            alert(err instanceof Error ? err.message : '停用失败');
        }
    };

    const handleAccountSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!accountModalMode) return;
        setError('');
        setSubmitting(true);
        try {
            if (accountModalMode === 'create') {
                if (!accountForm.username || !accountForm.password || !accountForm.displayName) {
                    throw new Error('请填写用户名、密码和显示名称');
                }
                const isRoot = accountForm.role === 'superadmin';
                if (!isRoot && !accountForm.groupId) throw new Error('请选择人员分组');
                await api.createUser({
                    username: accountForm.username,
                    password: accountForm.password,
                    displayName: accountForm.displayName,
                    role: isRoot ? 'superadmin' : 'agent',
                    groupId: isRoot ? undefined : accountForm.groupId,
                    position: isRoot ? null : resolvePosition(accountForm.groupId, accountForm.position),
                });
                setNotice('用户已创建');
            } else if (accountModalMode === 'edit' && selectedUser) {
                const previousRole = selectedUser.role === 'superadmin' ? 'superadmin' : 'agent';
                const nextRole = accountForm.role === 'superadmin' ? 'superadmin' : 'agent';
                const updates: Parameters<typeof api.updateUser>[1] = {};
                if (accountForm.displayName !== selectedUser.displayName) updates.displayName = accountForm.displayName;
                if (nextRole !== previousRole) updates.role = nextRole;
                if (previousRole === 'superadmin' && nextRole === 'agent') {
                    if (!accountForm.groupId) throw new Error('降级为普通人员时必须选择分组');
                    updates.groupId = accountForm.groupId;
                    updates.position = resolvePosition(accountForm.groupId, accountForm.position);
                }
                if (Object.keys(updates).length === 0) {
                    closeModal();
                    return;
                }
                await api.updateUser(selectedUser.id, updates);
                setNotice('用户资料已更新');
            } else if (accountModalMode === 'reset' && selectedUser) {
                if (!accountForm.password || accountForm.password.length < 6) throw new Error('新密码长度至少6位');
                await api.resetUserPassword(selectedUser.id, accountForm.password);
                setNotice('密码已重置');
            } else if (accountModalMode === 'merge' && selectedUser) {
                if (!targetUserId) throw new Error('请选择目标账号');
                const targetUser = users.find(user => user.id === targetUserId);
                if (!confirm(`确定要将 "${selectedUser.displayName}" 合并到 "${targetUser?.displayName}" 吗？`)) return;
                await api.mergeUsers(selectedUser.id, Number(targetUserId));
                setNotice('账号已合并');
            }
            closeModal();
            await loadData();
        } catch (err) {
            setError(err instanceof Error ? err.message : '操作失败');
        } finally {
            setSubmitting(false);
        }
    };

    const resolvePosition = (groupId: string, position: PersonnelGroupPosition): PersonnelGroupPosition | null => {
        const group = groups.find(item => item.id === groupId);
        return group?.kind === 'customer_service' ? position : null;
    };

    const togglePermission = (tier: 'base' | 'leaderExtra', key: PermissionKey) => {
        const field = tier;
        setPermissionDraft(prev => {
            const current = new Set(prev[field]);
            if (current.has(key)) {
                current.delete(key);
                for (const item of catalog) {
                    if (item.prerequisites.includes(key)) current.delete(item.key);
                }
            } else {
                current.add(key);
                addPrerequisites(current, key);
            }
            if (tier === 'base') {
                return {
                    base: [...current],
                    leaderExtra: prev.leaderExtra.filter(leaderKey => !current.has(leaderKey)),
                };
            }
            return {
                ...prev,
                leaderExtra: [...current].filter(leaderKey => !prev.base.includes(leaderKey)),
            };
        });
    };

    const setCategoryPermissions = (tier: 'base' | 'leaderExtra', items: PermissionCatalogItem[], checked: boolean) => {
        setPermissionDraft(prev => {
            const current = new Set(prev[tier]);
            const categoryKeys = new Set(items.map(item => item.key));
            if (checked) {
                for (const item of items) {
                    current.add(item.key);
                    addPrerequisites(current, item.key);
                }
            } else {
                for (const key of categoryKeys) {
                    current.delete(key);
                }
                for (const item of catalog) {
                    if (item.prerequisites.some(prerequisite => categoryKeys.has(prerequisite))) {
                        current.delete(item.key);
                    }
                }
            }
            if (tier === 'base') {
                return {
                    base: [...current],
                    leaderExtra: prev.leaderExtra.filter(key => !current.has(key)),
                };
            }
            return {
                ...prev,
                leaderExtra: [...current].filter(key => !prev.base.includes(key)),
            };
        });
    };

    const addPrerequisites = (target: Set<PermissionKey>, key: PermissionKey) => {
        const item = catalogByKey.get(key);
        if (!item) return;
        for (const prerequisite of item.prerequisites) {
            target.add(prerequisite);
            addPrerequisites(target, prerequisite);
        }
    };

    const saveGroupPermissions = async () => {
        if (!selectedGroup) return;
        setError('');
        setSavingPermissions(true);
        try {
            const response = await api.replacePersonnelGroupPermissions(selectedGroup.id, {
                version: selectedGroup.version,
                base: permissionDraft.base,
                leaderExtra: selectedGroup.kind === 'customer_service' ? permissionDraft.leaderExtra : [],
            });
            setGroups(prev => prev.map(group => group.id === response.group.id ? response.group : group));
            setNotice('权限配置已保存');
        } catch (err) {
            const message = err instanceof Error ? err.message : '';
            setError(!message || message === 'Internal server error' ? '保存权限失败，请稍后重试' : message);
        } finally {
            setSavingPermissions(false);
        }
    };

    const saveGroupMeta = async (group: PersonnelGroup, updates: { name?: string; description?: string | null; isActive?: boolean }) => {
        try {
            const response = await api.updatePersonnelGroup(group.id, { version: group.version, ...updates });
            setGroups(prev => prev.map(item => item.id === response.group.id ? response.group : item));
            setNotice('权限组已更新');
        } catch (err) {
            setError(err instanceof Error ? err.message : '更新权限组失败');
        }
    };

    const createGroup = async (event: React.FormEvent) => {
        event.preventDefault();
        try {
            const response = await api.createPersonnelGroup({
                name: groupForm.name,
                description: groupForm.description || null,
            });
            setGroups(prev => [...prev, response.group].sort((left, right) => left.name.localeCompare(right.name)));
            setSelectedGroupId(response.group.id);
            setGroupFormOpen(false);
            setGroupForm({ name: '', description: '' });
            setNotice('客服权限组已创建');
        } catch (err) {
            setError(err instanceof Error ? err.message : '创建权限组失败');
        }
    };

    const deleteGroup = async (group: PersonnelGroup) => {
        if (!confirm(`确定删除权限组 "${group.name}" 吗？`)) return;
        try {
            await api.deletePersonnelGroup(group.id, group.version);
            setGroups(prev => prev.filter(item => item.id !== group.id));
            setSelectedGroupId(null);
            setNotice('权限组已删除');
        } catch (err) {
            setError(err instanceof Error ? err.message : '删除权限组失败');
        }
    };

    const setDefaultGroup = async (group: PersonnelGroup) => {
        try {
            await api.setPersonnelGroupDefault(group.id, group.version);
            await loadData();
            setNotice('默认客服组已更新');
        } catch (err) {
            setError(err instanceof Error ? err.message : '设置默认组失败');
        }
    };

    const saveIdentity = async (user: UserInfo) => {
        if (!identityDraft.groupId) return;
        setError('');
        try {
            await api.moveUserGroupMembership(user.id, {
                groupId: identityDraft.groupId,
                position: resolvePosition(identityDraft.groupId, identityDraft.position),
            });
            setNotice('人员分组已更新');
            await loadPolicyData();
            setPersonEffectiveVersion(value => value + 1);
        } catch (err) {
            setError(err instanceof Error ? err.message : '调整分组失败');
        }
    };

    const changeKnowledgeOverride = async (user: UserInfo, effect: OverrideChoice) => {
        setError('');
        setSavingOverride(true);
        try {
            await api.setPermissionOverride(user.id, KNOWLEDGE_OVERRIDE_KEY, effect);
            setNotice('个人权限已更新');
            await loadPolicyData();
            setPersonEffectiveVersion(value => value + 1);
        } catch (err) {
            setError(err instanceof Error ? err.message : '更新个人权限失败');
        } finally {
            setSavingOverride(false);
        }
    };

    const selectPerson = (user: UserInfo) => {
        setSelectedPersonId(user.id);
        setMobileDetailOpen(true);
    };

    const toggleEmailAssignment = async (user: UserInfo) => {
        const membership = userMembership(user);
        if (!canManageMembership || savingEmailAssignment || user.role !== 'agent' || !membership || membership.group.kind !== 'support') return;
        const currentEnabled = membership.allowEmailAssignment === true;
        const nextEnabled = !currentEnabled;
        if (!nextEnabled) {
            const confirmed = confirm(`确定关闭“${user.displayName}”的接收邮件指派吗？关闭后将停止接收新的邮件指派，已指派的存量任务仍可继续处理。`);
            if (!confirmed) return;
        }
        setError('');
        setNotice('');
        const memberSnapshotVersion = membersByUserId.get(user.id)?.authorizationVersion ?? null;
        if (!memberSnapshotVersion) {
            await loadData();
            setError('人员设置版本已变化，已自动刷新，请重新确认后再操作');
            return;
        }
        setSavingEmailAssignment(true);
        try {
            await api.setUserEmailAssignment(user.id, {
                enabled: nextEnabled,
                expectedAuthorizationVersion: memberSnapshotVersion,
            });
            setNotice(nextEnabled ? '已开启接收邮件指派' : '已关闭接收邮件指派');
            await loadPolicyData();
            setPersonEffectiveVersion(value => value + 1);
        } catch (err) {
            const apiErr = err as Error & { status?: number; code?: string };
            if (apiErr.status === 409 || apiErr.code === 'AUTHORIZATION_VERSION_CONFLICT') {
                await loadData();
                setError('人员设置已有变化，已自动刷新，请重新确认后再操作');
            } else {
                setError(apiErr instanceof Error ? apiErr.message : '更新邮件指派开关失败');
            }
        } finally {
            setSavingEmailAssignment(false);
        }
    };

    const toggleAdditionalSupportAccess = async (user: UserInfo) => {
        const membership = userMembership(user);
        if (!canManageAdditionalSupportAccess || user.role !== 'agent' || user.isActive === false || membership?.group.kind !== 'customer_service' || membership.group.isActive !== true) return;
        const enabled = !additionalAccessesByUserId.has(user.id);
        const actionLabel = enabled ? '授予' : '撤销';
        const confirmation = enabled
            ? `确定授予“${user.displayName}”支持组组员权限吗？该用户仍保留客服组身份、原有指派范围和统计归属，只额外获得支持组组员可用功能。`
            : `确定撤销“${user.displayName}”的支持组组员权限吗？该用户仍保留客服组身份、原有指派范围和统计归属。`;
        if (!confirm(confirmation)) return;
        setError('');
        try {
            await api.setAdditionalSupportAccess(user.id, {
                enabled,
                expectedAuthorizationVersion: additionalAuthorizationVersion,
            });
            setNotice(`${actionLabel}支持组附加权限成功`);
            await loadPolicyData();
            setPersonEffectiveVersion(value => value + 1);
        } catch (err) {
            setError(err instanceof Error ? err.message : `${actionLabel}支持组附加权限失败`);
        }
    };

    const selectedGroupSupportsLeader = selectedGroup?.kind === 'customer_service';
    const visibleCatalog = selectedGroup
        ? grantableCatalog.filter(permission => permission.allowedKinds.includes(selectedGroup.kind))
        : [];
    const activePermissionKeys = permissionView === 'base' ? permissionDraft.base : permissionDraft.leaderExtra;
    const selectedGroupDescription = selectedGroup?.isSystem
        ? SYSTEM_GROUP_DESCRIPTIONS[selectedGroup.kind]
        : selectedGroup?.description || '尚未填写分组说明。';

    const renderPersonDetail = (person: UserInfo) => {
        const isAdmin = person.role === 'superadmin';
        const isActive = person.isActive !== false;
        const membership = userMembership(person);
        const additionalSupportEligible = person.role === 'agent'
            && isActive
            && membership?.group.kind === 'customer_service'
            && membership.group.isActive === true;
        const hasAdditionalSupportAccess = additionalAccessesByUserId.has(person.id);
        const isSupportMember = person.role === 'agent' && membership?.group.kind === 'support';
        const allowEmailAssignment = membership?.allowEmailAssignment === true;
        const supportBaseKeys = membership?.group
            ? new Set(getGroupGrantKeys(membership.group, 'base'))
            : new Set<PermissionKey>();
        const supportHasEmailPermissions = supportBaseKeys.has('email:view') && supportBaseKeys.has('email:write');
        const showEmailAssignmentSwitch = isSupportMember
            && canManageMembership
            && ((isActive && membership?.group.isActive === true) || allowEmailAssignment);
        const emailAssignmentSwitchDisabled = savingEmailAssignment
            || (!allowEmailAssignment && (!isActive || membership?.group.isActive !== true || !supportHasEmailPermissions));
        const emailAssignmentStatusText = allowEmailAssignment
            ? (supportHasEmailPermissions
                ? '已开启，可接收新的邮件指派'
                : '已开启，但当前支持组缺少邮件查看或处理权限，暂不可接收新指派')
            : (supportHasEmailPermissions
                ? '未开启（停止接收新指派，已有任务仍可处理）'
                : '未开启（需支持组具备邮件查看与处理权限后才可开启）');
        const draftGroup = groups.find(group => group.id === identityDraft.groupId);
        const identityChanged = Boolean(identityDraft.groupId) && (
            identityDraft.groupId !== (membership?.group.id || '')
            || (draftGroup?.kind === 'customer_service' && identityDraft.position !== (membership?.position === 'leader' ? 'leader' : 'member'))
        );
        const overrideEffect: OverrideChoice = person.permissionOverrides?.find(item => item.permissionKey === KNOWLEDGE_OVERRIDE_KEY)?.effect || 'inherit';
        const knowledgeEnabled = personEffective ? personEffective.effectivePermissionKeys.includes(KNOWLEDGE_OVERRIDE_KEY) : null;
        const effectiveByCategory = personEffective
            ? groupKeysByCategory(personEffective.effectivePermissionKeys, catalogByKey)
            : [];

        return (
            <div className="person-detail-body">
                <button type="button" className="person-back" onClick={() => setMobileDetailOpen(false)}>
                    <ChevronLeft size={16} />
                    返回人员列表
                </button>

                <header className="person-header">
                    <span className="person-avatar large" aria-hidden="true">{(person.displayName || person.username).slice(0, 1).toUpperCase()}</span>
                    <div className="person-header-copy">
                        <h3>{person.displayName}</h3>
                        <p>{person.username}{person.employeeId ? ` · 工号 ${person.employeeId}` : ''}</p>
                    </div>
                    <span className={`status-badge ${isActive ? 'active' : 'disabled'}`}>{isActive ? '启用' : '停用'}</span>
                    {canManageAccount && (
                        <button type="button" className="btn-secondary compact with-icon" onClick={() => openEditUser(person)}>
                            <Edit2 size={14} />
                            编辑资料
                        </button>
                    )}
                </header>

                <section className="detail-section" aria-labelledby="detail-identity">
                    <h4 id="detail-identity">身份</h4>
                    <div className="detail-field">
                        <label htmlFor="person-role">角色</label>
                        <div className="detail-field-control">
                            <SelectWrap><select
                                id="person-role"
                                value={isAdmin ? 'superadmin' : 'agent'}
                                disabled={!canManageAccount || !canManageAdminRole || !isActive}
                                onChange={event => openEditUser(person, event.target.value === 'superadmin' ? 'superadmin' : 'agent')}
                            >
                                <option value="agent">普通人员</option>
                                <option value="superadmin">管理员</option>
                            </select></SelectWrap>
                            {!canManageAdminRole && (
                                <span className="lock-note"><Lock size={12} aria-hidden="true" />只有指定的管理员可以调整管理员身份</span>
                            )}
                        </div>
                    </div>
                    {!isAdmin && (
                        <>
                            <div className="detail-field">
                                <label htmlFor="person-group">分组</label>
                                <div className="detail-field-control">
                                    <SelectWrap><select
                                        id="person-group"
                                        value={identityDraft.groupId}
                                        disabled={!canManageMembership || !isActive}
                                        onChange={event => setIdentityDraft(prev => ({ ...prev, groupId: event.target.value }))}
                                    >
                                        <option value="">未分组</option>
                                        {groups.filter(group => group.isActive || group.id === membership?.group.id).map(group => (
                                            <option key={group.id} value={group.id}>{group.name}（{groupKindLabel(group.kind)}）</option>
                                        ))}
                                    </select></SelectWrap>
                                </div>
                            </div>
                            {draftGroup?.kind === 'customer_service' && (
                                <div className="detail-field">
                                    <label htmlFor="person-position">职位</label>
                                    <div className="detail-field-control">
                                        <SelectWrap><select
                                            id="person-position"
                                            value={identityDraft.position}
                                            disabled={!canManageMembership || !isActive}
                                            onChange={event => setIdentityDraft(prev => ({ ...prev, position: event.target.value as PersonnelGroupPosition }))}
                                        >
                                            <option value="member">组员</option>
                                            <option value="leader">组长</option>
                                        </select></SelectWrap>
                                    </div>
                                </div>
                            )}
                            {identityChanged && canManageMembership && (
                                <div className="detail-field">
                                    <span />
                                    <div className="detail-field-control">
                                        <button type="button" className="btn-primary compact" onClick={() => void saveIdentity(person)}>
                                            <Check size={14} />
                                            保存分组
                                        </button>
                                    </div>
                                </div>
                            )}
                            {additionalSupportEligible && canManageAdditionalSupportAccess && (
                                <div className="detail-field">
                                    <span>兼支持组权限</span>
                                    <div className="detail-field-control">
                                        <label className="switch-control">
                                            <input
                                                type="checkbox"
                                                role="switch"
                                                checked={hasAdditionalSupportAccess}
                                                onChange={() => void toggleAdditionalSupportAccess(person)}
                                                aria-label="兼支持组权限"
                                            />
                                            <span>{hasAdditionalSupportAccess ? '已开启，同时可使用支持组功能' : '未开启'}</span>
                                        </label>
                                    </div>
                                </div>
                            )}
                            {showEmailAssignmentSwitch && (
                                <div className="detail-field">
                                    <span>允许被指派邮件</span>
                                    <div className="detail-field-control">
                                        <label className="switch-control">
                                            <input
                                                type="checkbox"
                                                role="switch"
                                                checked={allowEmailAssignment}
                                                disabled={emailAssignmentSwitchDisabled}
                                                onChange={() => void toggleEmailAssignment(person)}
                                                aria-label="允许被指派邮件"
                                            />
                                            <span>{emailAssignmentStatusText}</span>
                                        </label>
                                    </div>
                                </div>
                            )}
                        </>
                    )}
                </section>

                <section className="detail-section" aria-labelledby="detail-permissions">
                    <h4 id="detail-permissions">功能权限</h4>
                    {isAdmin ? (
                        <p className="inline-note" role="note"><Info size={14} aria-hidden="true" />管理员默认拥有全部功能权限，无需单独设置。</p>
                    ) : (
                        <>
                            <div className="override-row">
                                <div className="override-copy">
                                    <strong>收件箱知识库</strong>
                                    <small>
                                        控制邮件详情里的知识助手按钮。
                                        {knowledgeEnabled !== null && `当前：${knowledgeEnabled ? '可使用' : '不可使用'}`}
                                    </small>
                                </div>
                                {canManagePolicy && isActive ? (
                                    <div className="segmented" role="radiogroup" aria-label="收件箱知识库权限">
                                        {OVERRIDE_CHOICES.map(choice => (
                                            <button
                                                key={choice.value}
                                                type="button"
                                                role="radio"
                                                aria-checked={overrideEffect === choice.value}
                                                className={overrideEffect === choice.value ? 'active' : ''}
                                                disabled={savingOverride}
                                                onClick={() => {
                                                    if (overrideEffect !== choice.value) void changeKnowledgeOverride(person, choice.value);
                                                }}
                                            >
                                                {choice.label}
                                            </button>
                                        ))}
                                    </div>
                                ) : (
                                    <span className="override-readonly">{OVERRIDE_CHOICES.find(choice => choice.value === overrideEffect)?.label}</span>
                                )}
                            </div>

                            {canViewEffective && (
                                <div className="effective-block">
                                    <div className="effective-block-header">
                                        <strong>
                                            当前拥有的权限
                                            {personEffective ? `（${personEffective.effectivePermissionKeys.length} 项）` : ''}
                                        </strong>
                                        <button type="button" className="link-button" onClick={() => setShowAllPermissions(value => !value)} disabled={!personEffective}>
                                            {showAllPermissions ? '收起' : '查看全部有效权限'}
                                        </button>
                                    </div>
                                    {personEffective && (
                                        <>
                                            {personEffective.additionalGroups && personEffective.additionalGroups.length > 0 && (
                                                <div className="effective-source">
                                                    附加权限来源：{personEffective.additionalGroups.map(group => `${group.name}（支持组组员权限）`).join('、')}
                                                </div>
                                            )}
                                            <div className="effective-categories" aria-label="有效权限列表">
                                                {effectiveByCategory.map(([category, keys]) => (
                                                    <div key={category} className="effective-category">
                                                        <span className="effective-category-name">
                                                            {PERMISSION_CATEGORY_LABELS[category] || '其他功能'}
                                                            <em>{keys.length}</em>
                                                        </span>
                                                        {showAllPermissions && (
                                                            <div className="permission-chip-list">
                                                                {keys.map(key => <span key={key}>{permissionLabel(key)}</span>)}
                                                            </div>
                                                        )}
                                                    </div>
                                                ))}
                                            </div>
                                        </>
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </section>

                {canManageAccount && (
                    <section className="detail-section" aria-labelledby="detail-account">
                        <h4 id="detail-account">账号操作</h4>
                        <div className="detail-actions">
                            <button type="button" className="btn-secondary compact with-icon" onClick={() => openResetPassword(person)}>
                                <Key size={14} />
                                重置密码
                            </button>
                            {person.employeeId && (
                                <button type="button" className="btn-secondary compact with-icon" onClick={() => openMergeUser(person)}>
                                    <GitMerge size={14} />
                                    合并账号
                                </button>
                            )}
                        </div>
                    </section>
                )}

                {canManageAccount && isActive && (
                    <section className="detail-section danger-zone" aria-labelledby="detail-danger">
                        <h4 id="detail-danger">危险操作</h4>
                        <div className="danger-row">
                            <p>停用后该账号无法登录，历史数据保留。</p>
                            <button type="button" className="btn-secondary compact danger with-icon" onClick={() => void handleDisableUser(person)}>
                                <Ban size={14} />
                                停用账号
                            </button>
                        </div>
                    </section>
                )}
            </div>
        );
    };

    if (loading) {
        return (
            <div className="user-management">
                <div className="loading-state">加载中...</div>
            </div>
        );
    }

    return (
        <div className="user-management">
            <div className="user-management-header">
                <div>
                    <h2>人员管理</h2>
                    <p>管理人员账号、所属分组和可使用的功能。</p>
                </div>
                <button
                    className="btn-secondary compact"
                    onClick={() => {
                        if (activeTab === 'analyticsScopes') {
                            setAnalyticsScopeRefreshKey(prev => prev + 1);
                        } else {
                            void loadData();
                        }
                    }}
                >
                    <RefreshCw size={16} />
                    刷新
                </button>
            </div>

            <div className="user-tabs" role="tablist" aria-label="人员管理视图">
                <button role="tab" aria-selected={activeTab === 'people'} className={activeTab === 'people' ? 'active' : ''} onClick={() => setActiveTab('people')}>人员</button>
                {canManagePolicy && <button role="tab" aria-selected={activeTab === 'groups'} className={activeTab === 'groups' ? 'active' : ''} onClick={() => setActiveTab('groups')}>权限组</button>}
                {canManageAnalyticsScopes && <button role="tab" aria-selected={activeTab === 'analyticsScopes'} className={activeTab === 'analyticsScopes' ? 'active' : ''} onClick={() => setActiveTab('analyticsScopes')}>报表业务线权限</button>}
                {canViewAudit && <button role="tab" aria-selected={activeTab === 'audit'} className={activeTab === 'audit' ? 'active' : ''} onClick={() => setActiveTab('audit')}>变更记录</button>}
            </div>

            {error && <div className="error-message" role="alert"><AlertCircle size={14} aria-hidden="true" />{error}</div>}
            {notice && <div className="success-message" role="status"><CheckCircle2 size={14} aria-hidden="true" />{notice}</div>}

            {activeTab === 'people' && (
                <section className={`people-layout ${mobileDetailOpen ? 'show-detail' : ''}`}>
                    <PeopleList peopleSearch={peopleSearch} setPeopleSearch={setPeopleSearch} canManageAccount={canManageAccount}
                        openCreateUser={openCreateUser} filterChips={filterChips} peopleGroupFilter={peopleGroupFilter}
                        setPeopleGroupFilter={setPeopleGroupFilter} filteredUsers={filteredUsers} users={users}
                        userMembership={userMembership} selectedPersonId={selectedPersonId} selectPerson={selectPerson}
                        positionLabel={positionLabel} getDepartmentFallbackLabel={getDepartmentFallbackLabel} />

                    <div className="person-detail">
                        {selectedPerson ? renderPersonDetail(selectedPerson) : (
                            <div className="person-detail-empty">从左侧选择一位人员，查看并调整身份和权限。</div>
                        )}
                    </div>
                </section>
            )}

            {activeTab === 'groups' && canManagePolicy && (
                <section className="user-section permission-layout">
                    <aside className="group-list-panel">
                        <div className="section-toolbar">
                            <div>
                                <strong>权限组</strong>
                                <span>{groups.length} 个</span>
                            </div>
                            <button className="btn-secondary compact" onClick={() => setGroupFormOpen(true)}>
                                <Plus size={14} />
                                新增客服组
                            </button>
                        </div>
                        <div className="group-list">
                            {groups.map(group => (
                                <button
                                    key={group.id}
                                    className={`group-list-item ${selectedGroup?.id === group.id ? 'active' : ''}`}
                                    onClick={() => setSelectedGroupId(group.id)}
                                >
                                    <span>{group.name}</span>
                                    <small>{groupKindLabel(group.kind)} · {group.memberCount} 人</small>
                                    {group.isDefaultCustomerService && <em>新员工默认</em>}
                                </button>
                            ))}
                        </div>
                    </aside>

                    {selectedGroup && (
                        <div className="group-detail-panel">
                            <div className="group-detail-header">
                                <div>
                                    <div className="group-title-line">
                                        <h3>{selectedGroup.name}</h3>
                                        <span className={`status-badge ${selectedGroup.isActive ? 'active' : 'disabled'}`}>
                                            {selectedGroup.isActive ? '使用中' : '已停用'}
                                        </span>
                                        {selectedGroup.isSystem && <span className="group-type-badge">系统固定组</span>}
                                        {selectedGroup.isDefaultCustomerService && <span className="group-type-badge accent">新员工默认</span>}
                                    </div>
                                    <p>{selectedGroupDescription}</p>
                                    <div className="group-summary" aria-label="分组概况">
                                        <span><Users size={14} />{selectedGroup.memberCount} 人</span>
                                        <span><ShieldCheck size={14} />{permissionDraft.base.length} 项全组权限</span>
                                        {selectedGroupSupportsLeader && <span>{permissionDraft.leaderExtra.length} 项组长额外权限</span>}
                                    </div>
                                </div>
                                <div className="group-actions">
                                    {selectedGroup.kind === 'customer_service' && !selectedGroup.isDefaultCustomerService && selectedGroup.isActive && (
                                        <button className="btn-secondary compact" onClick={() => void setDefaultGroup(selectedGroup)}>设为新员工默认组</button>
                                    )}
                                    {!selectedGroup.isSystem && selectedGroup.memberCount === 0 && (
                                        <button className="btn-secondary compact danger" onClick={() => void deleteGroup(selectedGroup)}>删除</button>
                                    )}
                                </div>
                            </div>

                            {selectedGroup.isSystem ? (
                                <p className="inline-note" role="note">
                                    <Lock size={14} aria-hidden="true" />
                                    这是系统固定分组，名称、说明和启停状态不可修改；你仍可以调整下面的功能权限。
                                </p>
                            ) : (
                                <div className="group-meta-grid">
                                    <label>
                                        分组名称
                                        <input
                                            value={selectedGroup.name}
                                            disabled={!selectedGroupCanEditMeta}
                                            onChange={event => setGroups(prev => prev.map(group => group.id === selectedGroup.id ? { ...group, name: event.target.value } : group))}
                                            onBlur={event => {
                                                if (selectedGroupCanEditMeta && event.target.value.trim()) {
                                                    void saveGroupMeta(selectedGroup, { name: event.target.value.trim() });
                                                }
                                            }}
                                        />
                                    </label>
                                    <label>
                                        分组说明
                                        <input
                                            value={selectedGroup.description || ''}
                                            disabled={!selectedGroupCanEditMeta}
                                            onChange={event => setGroups(prev => prev.map(group => group.id === selectedGroup.id ? { ...group, description: event.target.value } : group))}
                                            onBlur={event => {
                                                if (selectedGroupCanEditMeta) {
                                                    void saveGroupMeta(selectedGroup, { description: event.target.value || null });
                                                }
                                            }}
                                        />
                                    </label>
                                    <label className="switch-row">
                                        <input
                                            type="checkbox"
                                            checked={selectedGroup.isActive}
                                            disabled={!selectedGroupCanToggleActive}
                                            onChange={event => void saveGroupMeta(selectedGroup, { isActive: event.target.checked })}
                                        />
                                        启用该组
                                    </label>
                                </div>
                            )}

                            <div className="permission-matrix">
                                <div className="permission-matrix-header">
                                    <div>
                                        <strong>可使用的功能</strong>
                                        <span>{selectedGroupSupportsLeader ? '分别设置组员和组长能使用哪些功能。' : '该分组内所有人员使用同一套权限。'}</span>
                                    </div>
                                    <button className="btn-primary" disabled={!permissionDraftChanged || savingPermissions} onClick={() => void saveGroupPermissions()}>
                                        <Check size={16} />
                                        {savingPermissions ? '保存中...' : '保存权限'}
                                    </button>
                                </div>
                                {selectedGroupSupportsLeader && (
                                    <div className="permission-view-tabs" role="tablist" aria-label="权限配置对象">
                                        <button
                                            type="button"
                                            role="tab"
                                            aria-label="组员权限"
                                            aria-selected={permissionView === 'base'}
                                            className={permissionView === 'base' ? 'active' : ''}
                                            onClick={() => setPermissionView('base')}
                                        >
                                            <span>组员权限</span>
                                            <small>全组人员都拥有 · {permissionDraft.base.length} 项</small>
                                        </button>
                                        <button
                                            type="button"
                                            role="tab"
                                            aria-label="组长额外权限"
                                            aria-selected={permissionView === 'leaderExtra'}
                                            className={permissionView === 'leaderExtra' ? 'active' : ''}
                                            onClick={() => setPermissionView('leaderExtra')}
                                        >
                                            <span>组长额外权限</span>
                                            <small>在组员权限上额外增加 · {permissionDraft.leaderExtra.length} 项</small>
                                        </button>
                                    </div>
                                )}
                                <p className="permission-context" role="note">
                                    <Info size={14} aria-hidden="true" />
                                    <strong>{selectedGroupSupportsLeader && permissionView === 'leaderExtra' ? '正在配置：客服组长' : selectedGroupSupportsLeader ? '正在配置：客服组员' : '正在配置：全组人员'}</strong>
                                    <span>
                                        {selectedGroupSupportsLeader && permissionView === 'leaderExtra'
                                            ? `组长会继承全部 ${permissionDraft.base.length} 项组员权限，这里只需选择额外增加的功能。最终可用 ${leaderEffectiveKeys.length} 项。`
                                            : '勾选功能时，系统会自动补齐它依赖的查看权限；取消基础权限时，依赖它的功能也会一并取消。'}
                                    </span>
                                </p>
                                {permissionDraftChanged && (
                                    <div className="permission-diff" role="status">
                                        <strong>有未保存的修改</strong>
                                        <span>组员权限：新增 {permissionDiff.base.added.length}，移除 {permissionDiff.base.removed.length}</span>
                                        {selectedGroupSupportsLeader && <span>组长额外权限：新增 {permissionDiff.leaderExtra.added.length}，移除 {permissionDiff.leaderExtra.removed.length}</span>}
                                    </div>
                                )}
                                {Object.entries(groupByCategory(visibleCatalog)).map(([category, items]) => (
                                    <div className="permission-category" key={category}>
                                        <div className="permission-category-header">
                                            <h4>{PERMISSION_CATEGORY_LABELS[category] || '其他功能'}</h4>
                                            <span className="permission-category-count">
                                                {items.filter(item => (permissionView === 'leaderExtra' && permissionDraft.base.includes(item.key)) || activePermissionKeys.includes(item.key)).length} / {items.length}
                                            </span>
                                            {(() => {
                                                const tier = permissionView === 'base' ? 'base' : 'leaderExtra';
                                                const selectableItems = tier === 'base' ? items : items.filter(item => !permissionDraft.base.includes(item.key));
                                                const state = categoryState(selectableItems, activePermissionKeys);
                                                return (
                                                    <button
                                                        type="button"
                                                        className="text-button"
                                                        disabled={selectableItems.length === 0}
                                                        aria-label={`${PERMISSION_CATEGORY_LABELS[category] || '其他功能'}${state.label}`}
                                                        onClick={() => setCategoryPermissions(tier, selectableItems, state.nextChecked)}
                                                    >
                                                        {state.label}
                                                    </button>
                                                );
                                            })()}
                                        </div>
                                        <div className="permission-options">
                                            {items.map(item => {
                                                const inherited = permissionView === 'leaderExtra' && permissionDraft.base.includes(item.key);
                                                const checked = inherited || activePermissionKeys.includes(item.key);
                                                return (
                                                    <label className={`permission-option ${inherited ? 'inherited' : ''}`} key={item.key}>
                                                        <span className="permission-option-copy">
                                                            <strong>{permissionLabel(item.key)}</strong>
                                                            <small>{permissionDescription(item.key)}</small>
                                                            {item.prerequisites.length > 0 && (
                                                                <em>需要先拥有：{item.prerequisites.map(permissionLabel).join('、')}</em>
                                                            )}
                                                        </span>
                                                        {inherited && <span className="inherited-label">已随组员权限获得</span>}
                                                    <input
                                                        type="checkbox"
                                                            checked={checked}
                                                            disabled={inherited}
                                                            aria-label={`${permissionLabel(item.key)}${inherited ? '，已从组员权限继承' : ''}`}
                                                            onChange={() => togglePermission(permissionView === 'base' ? 'base' : 'leaderExtra', item.key)}
                                                    />
                                                    </label>
                                                );
                                            })}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </section>
            )}

            {activeTab === 'analyticsScopes' && canManageAnalyticsScopes && (
                <AnalyticsScopeSection refreshKey={analyticsScopeRefreshKey} />
            )}

            {activeTab === 'audit' && canViewAudit && (
                <AuthorizationAudit auditLogs={auditLogs} users={users} groups={groups} />
            )}

            {accountModalMode && (
                <AccountModal
                    mode={accountModalMode}
                    selectedUser={selectedUser}
                    users={users}
                    groups={groups}
                    form={accountForm}
                    setForm={setAccountForm}
                    targetUserId={targetUserId}
                    setTargetUserId={setTargetUserId}
                    error={error}
                    submitting={submitting}
                    canManageAdminRole={canManageAdminRole}
                    onClose={closeModal}
                    onSubmit={handleAccountSubmit}
                />
            )}

            {groupFormOpen && (
                <div className="modal-overlay" onClick={() => setGroupFormOpen(false)}>
                    <div className="modal-content" onClick={event => event.stopPropagation()}>
                        <h3>新增客服权限组</h3>
                        <form onSubmit={createGroup}>
                            <div className="form-group">
                                <label>名称 *</label>
                                <input value={groupForm.name} onChange={event => setGroupForm(prev => ({ ...prev, name: event.target.value }))} required />
                            </div>
                            <div className="form-group">
                                <label>说明</label>
                                <input value={groupForm.description} onChange={event => setGroupForm(prev => ({ ...prev, description: event.target.value }))} />
                            </div>
                            <div className="modal-actions">
                                <button type="button" className="btn-secondary" onClick={() => setGroupFormOpen(false)}>取消</button>
                                <button type="submit" className="btn-primary">创建</button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

function groupByCategory(items: PermissionCatalogItem[]) {
    return items.reduce<Record<string, PermissionCatalogItem[]>>((groups, item) => {
        if (!groups[item.category]) groups[item.category] = [];
        groups[item.category].push(item);
        return groups;
    }, {});
}

function groupKeysByCategory(keys: PermissionKey[], catalogByKey: Map<PermissionKey, PermissionCatalogItem>) {
    const grouped = new Map<string, PermissionKey[]>();
    for (const key of keys) {
        const category = catalogByKey.get(key)?.category || 'other';
        grouped.set(category, [...(grouped.get(category) || []), key]);
    }
    return [...grouped.entries()];
}
