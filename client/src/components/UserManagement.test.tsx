// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { api, type PersonnelGroup, type PermissionCatalogItem, type PermissionKey, type UserInfo } from '../api/client';
import { AuthorizationProvider, type CurrentUser } from '../auth/authorization';
import UserManagement from './UserManagement';

const users: UserInfo[] = [
    { id: 1, username: 'root', displayName: 'Root', role: 'superadmin', isActive: true },
    { id: 2, username: 'agent-a', displayName: 'Agent A', role: 'agent', department: 'agent', isActive: true },
];

const groups: PersonnelGroup[] = [
    {
        id: '10',
        key: 'customer-service',
        name: '客服组',
        description: null,
        kind: 'customer_service',
        isSystem: true,
        isActive: true,
        isDefaultCustomerService: true,
        version: 1,
        memberCount: 1,
        permissions: [{ key: 'email:view', tier: 'base' }],
    },
    {
        id: '20',
        key: 'support',
        name: '支持组',
        description: null,
        kind: 'support',
        isSystem: true,
        isActive: true,
        isDefaultCustomerService: false,
        version: 1,
        memberCount: 0,
        permissions: [{ key: 'email:view', tier: 'base' }],
    },
];

const catalog: PermissionCatalogItem[] = [
    {
        key: 'email:view',
        label: 'Email view',
        description: 'Read mail.',
        category: 'email',
        risk: 'view',
        prerequisites: [],
        allowedKinds: ['customer_service', 'support'],
        rootOnly: false,
        initialGrants: { customerService: { base: true, leaderExtra: false }, support: true, operations: false },
    },
    {
        key: 'email:write',
        label: 'Email write',
        description: 'Reply to mail.',
        category: 'email',
        risk: 'operate',
        prerequisites: ['email:view'],
        allowedKinds: ['customer_service', 'support'],
        rootOnly: false,
        initialGrants: { customerService: { base: true, leaderExtra: false }, support: true, operations: false },
    },
    {
        key: 'notification:manage',
        label: 'Bot notification manage',
        description: 'Manage bot notification.',
        category: 'notification',
        risk: 'secret-bearing external side effect',
        prerequisites: [],
        allowedKinds: ['support', 'operations'],
        rootOnly: false,
        initialGrants: { customerService: { base: false, leaderExtra: false }, support: true, operations: true },
    },
];

function currentUser(keys: PermissionKey[], canManageAdminRole = true): CurrentUser {
    return {
        id: 1,
        username: 'root',
        displayName: 'Root',
        role: 'superadmin',
        canManageAdminRole,
        authorization: {
            state: 'ready',
            isRoot: true,
            group: null,
            position: null,
            effectivePermissionKeys: keys,
            sources: [],
            authorizationVersion: '1',
        },
    };
}

function renderUserManagement(keys: PermissionKey[], canManageAdminRole = true) {
    return render(
        <AuthorizationProvider initialUser={currentUser(keys, canManageAdminRole)}>
            <UserManagement />
        </AuthorizationProvider>
    );
}

beforeEach(() => {
    vi.spyOn(api, 'getUsers').mockResolvedValue({ users, permissions: { canManage: false } });
    vi.spyOn(api, 'getPermissionCatalog').mockResolvedValue({ catalog });
    vi.spyOn(api, 'getMemberSnapshot').mockResolvedValue(null);
    vi.spyOn(api, 'getPersonnelGroups').mockResolvedValue({ groups });
    vi.spyOn(api, 'getPersonnelGroupMembers').mockImplementation(async groupId => ({
        members: groupId === '10'
            ? [{ userId: 2, position: 'member', user: users[1] }]
            : [],
    }));
    vi.spyOn(api, 'getAdditionalSupportAccesses').mockResolvedValue({ accesses: [], authorizationVersion: '1' });
    vi.spyOn(api, 'setAdditionalSupportAccess').mockResolvedValue({
        success: true,
        changed: true,
        user: users[1],
        access: null,
        effectiveAuthorization: currentUser(['email:view']).authorization,
    });
    vi.spyOn(api, 'getPersonnelAuthorizationAudit').mockResolvedValue({
        logs: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
    vi.spyOn(api, 'setPermissionOverride').mockResolvedValue({ userId: 2, permissionKey: 'knowledge:chat:use', effect: 'deny' });
    vi.spyOn(api, 'createUser').mockResolvedValue(users[1]);
    vi.spyOn(api, 'updateUser').mockResolvedValue(users[0]);
    vi.spyOn(api, 'moveUserGroupMembership').mockResolvedValue({
        success: true,
        user: users[1],
        membership: { group: groups[1], position: null },
        effectiveAuthorization: currentUser(['email:view']).authorization,
    });
    vi.spyOn(api, 'replacePersonnelGroupPermissions').mockImplementation(async (groupId, payload) => {
        const group = groups.find(item => item.id === groupId) || groups[0];
        return {
            group: {
                ...group,
                version: group.version + 1,
                permissions: [
                    ...payload.base.map(key => ({ key, tier: 'base' as const })),
                    ...payload.leaderExtra.map(key => ({ key, tier: 'leader_extra' as const })),
                ],
            },
        };
    });
    vi.spyOn(api, 'getUserEffectivePermissions').mockResolvedValue({
        authorization: {
            ...currentUser(['email:view', 'email:write']).authorization,
            isRoot: false,
            group: { id: '10', key: 'customer-service', kind: 'customer_service', name: '客服组' },
            position: 'member',
        },
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('UserManagement personnel authorization UI', () => {
    it('shows only the personnel list for users without policy or account management permissions', async () => {
        renderUserManagement(['personnel:view']);

        expect(await screen.findByText('Agent A')).toBeTruthy();
        expect(screen.queryByRole('tab', { name: '权限组' })).toBeNull();
        expect(screen.queryByText('权限组')).toBeNull();
        expect(screen.queryByText('添加用户')).toBeNull();
        expect(api.getPersonnelGroups).not.toHaveBeenCalled();
    });

    it('creates non-root users with an explicit personnel group and customer-service position', async () => {
        renderUserManagement(['personnel:view', 'personnel:account:manage', 'personnel:membership:manage', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByText('添加用户'));
        fireEvent.change(screen.getByLabelText('用户名 *'), { target: { value: 'new-agent' } });
        fireEvent.change(screen.getByLabelText('密码 * (至少6位)'), { target: { value: 'secret1' } });
        fireEvent.change(screen.getByLabelText('显示名称 *'), { target: { value: 'New Agent' } });
        fireEvent.click(screen.getByText('确定'));

        await waitFor(() => {
            expect(api.createUser).toHaveBeenCalledWith(expect.objectContaining({
                username: 'new-agent',
                displayName: 'New Agent',
                role: 'agent',
                groupId: '10',
                position: 'member',
            }));
        });
    });

    it('renames ordinary personnel without exposing or submitting membership fields', async () => {
        renderUserManagement(['personnel:view', 'personnel:account:manage', 'personnel:membership:manage', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByText('Agent A'));
        fireEvent.click(screen.getByRole('button', { name: /编辑资料/ }));

        expect(screen.queryByLabelText('分组 *')).toBeNull();
        expect(screen.queryByLabelText('客服职位')).toBeNull();
        fireEvent.change(screen.getByLabelText('显示名称 *'), { target: { value: 'Renamed Agent' } });
        fireEvent.click(screen.getByText('确定'));

        await waitFor(() => {
            expect(api.updateUser).toHaveBeenCalledWith(2, { displayName: 'Renamed Agent' });
        });
        expect(api.updateUser).toHaveBeenCalledTimes(1);
    });

    it('moves personnel between groups through the membership API', async () => {
        renderUserManagement(['personnel:view', 'personnel:membership:manage', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByText('Agent A'));
        fireEvent.change(screen.getByLabelText('分组'), { target: { value: '20' } });
        fireEvent.click(screen.getByRole('button', { name: /保存分组/ }));

        await waitFor(() => {
            expect(api.moveUserGroupMembership).toHaveBeenCalledWith(2, {
                groupId: '20',
                position: null,
            });
        });
        expect(api.updateUser).not.toHaveBeenCalled();
    });

    it('demotes a superadmin with an explicit target group and position', async () => {
        renderUserManagement(['personnel:view', 'personnel:account:manage', 'personnel:membership:manage', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByText('Root'));
        fireEvent.change(screen.getByLabelText('角色'), { target: { value: 'agent' } });

        expect(screen.getByLabelText('分组 *')).toBeTruthy();
        expect(screen.getByLabelText('客服职位')).toBeTruthy();
        fireEvent.click(screen.getByText('确定'));

        await waitFor(() => {
            expect(api.updateUser).toHaveBeenCalledWith(1, {
                role: 'agent',
                groupId: '10',
                position: 'member',
            });
        });
    });

    it('grants additional support access without changing customer-service assignment identity', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        renderUserManagement(['personnel:view', 'personnel:membership:manage']);

        fireEvent.click(await screen.findByText('Agent A'));
        fireEvent.click(screen.getByRole('switch', { name: '兼支持组权限' }));

        await waitFor(() => {
            expect(api.setAdditionalSupportAccess).toHaveBeenCalledWith(2, {
                enabled: true,
                expectedAuthorizationVersion: '1',
            });
        });
        expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('原有指派范围和统计归属'));
    });

    it('presents system group permissions in Chinese and keeps permission draft changes available', async () => {
        renderUserManagement(['personnel:view', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByRole('tab', { name: '权限组' }));

        expect(await screen.findByText('这是系统固定分组，名称、说明和启停状态不可修改；你仍可以调整下面的功能权限。')).toBeTruthy();
        expect(screen.queryByLabelText('分组名称')).toBeNull();
        expect(screen.queryByText('Email view')).toBeNull();
        expect(screen.getByText('查看邮件')).toBeTruthy();
        expect(screen.getByText('需要先拥有：查看邮件')).toBeTruthy();
        expect((screen.getByRole('button', { name: /保存权限/ }) as HTMLButtonElement).disabled).toBe(true);

        fireEvent.click(screen.getByRole('tab', { name: '组长额外权限' }));
        expect(screen.getByText('已随组员权限获得')).toBeTruthy();
        expect((screen.getByRole('checkbox', { name: /查看邮件，已从组员权限继承/ }) as HTMLInputElement).disabled).toBe(true);

        fireEvent.click(screen.getByRole('tab', { name: '组员权限' }));
        const emailCategory = screen.getByRole('heading', { name: '邮件处理' }).closest('.permission-category');
        expect(emailCategory).toBeTruthy();
        const categoryCheckboxes = within(emailCategory as HTMLElement).getAllByRole('checkbox') as HTMLInputElement[];
        expect(categoryCheckboxes).toHaveLength(2);
        fireEvent.click(within(emailCategory as HTMLElement).getByRole('button', { name: /邮件处理补全/ }));

        expect(screen.getByText('组员权限：新增 1，移除 0')).toBeTruthy();
        expect((screen.getByRole('button', { name: /保存权限/ }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('shows bot notification permission with localized presentation for support groups', async () => {
        renderUserManagement(['personnel:view', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByRole('tab', { name: '权限组' }));
        const groupList = screen.getByText('2 个').closest('.group-list-panel');
        fireEvent.click(within(groupList as HTMLElement).getByRole('button', { name: /支持组/ }));

        expect(screen.getByRole('heading', { name: '通知设置' })).toBeTruthy();
        expect(screen.getByText('管理机器人通知')).toBeTruthy();
        expect(screen.queryByText('Bot notification manage')).toBeNull();
    });

    it('shows effective permissions with business labels instead of raw permission keys', async () => {
        renderUserManagement(['personnel:view', 'personnel:effective-access:view']);

        fireEvent.click(await screen.findByText('Agent A'));
        fireEvent.click(await screen.findByRole('button', { name: '查看全部有效权限' }));

        expect(screen.getByText('查看邮件')).toBeTruthy();
        expect(screen.getByText('处理和回复邮件')).toBeTruthy();
        expect(screen.queryByText('email:view')).toBeNull();
    });

    it('saves customer-service leader permissions separately from inherited member permissions', async () => {
        renderUserManagement(['personnel:view', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByRole('tab', { name: '权限组' }));
        fireEvent.click(screen.getByRole('tab', { name: '组长额外权限' }));
        fireEvent.click(screen.getByRole('checkbox', { name: '处理和回复邮件' }));
        fireEvent.click(screen.getByRole('button', { name: '保存权限' }));

        await waitFor(() => {
            expect(api.replacePersonnelGroupPermissions).toHaveBeenCalledWith('10', {
                version: 1,
                base: ['email:view'],
                leaderExtra: ['email:write'],
            });
        });
    });

    it('never submits leader permissions for support groups', async () => {
        renderUserManagement(['personnel:view', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByRole('tab', { name: '权限组' }));
        const groupList = screen.getByText('2 个').closest('.group-list-panel');
        fireEvent.click(within(groupList as HTMLElement).getByRole('button', { name: /支持组/ }));
        fireEvent.click(screen.getByRole('checkbox', { name: '处理和回复邮件' }));
        fireEvent.click(screen.getByRole('button', { name: '保存权限' }));

        await waitFor(() => {
            expect(api.replacePersonnelGroupPermissions).toHaveBeenCalledWith('20', {
                version: 1,
                base: ['email:view', 'email:write'],
                leaderExtra: [],
            });
        });
    });

    it('shows a Chinese fallback when permission saving returns an internal server error', async () => {
        vi.mocked(api.replacePersonnelGroupPermissions).mockRejectedValueOnce(new Error('Internal server error'));
        renderUserManagement(['personnel:view', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByRole('tab', { name: '权限组' }));
        fireEvent.click(screen.getByRole('checkbox', { name: '处理和回复邮件' }));
        fireEvent.click(screen.getByRole('button', { name: '保存权限' }));

        expect(await screen.findByText('保存权限失败，请稍后重试')).toBeTruthy();
        expect(screen.queryByText('Internal server error')).toBeNull();
    });
    it('locks the administrator role control when the current user is not the role owner', async () => {
        renderUserManagement(['personnel:view', 'personnel:account:manage'], false);

        fireEvent.click(await screen.findByText('Agent A'));

        expect((screen.getByLabelText('角色') as HTMLSelectElement).disabled).toBe(true);
        expect(screen.getByText('只有指定的管理员可以调整管理员身份')).toBeTruthy();
    });

    it('lets the role owner open the role change flow from the detail panel', async () => {
        renderUserManagement(['personnel:view', 'personnel:account:manage'], true);

        fireEvent.click(await screen.findByText('Agent A'));
        const select = screen.getByLabelText('角色') as HTMLSelectElement;
        expect(select.disabled).toBe(false);
        expect(screen.queryByText('只有指定的管理员可以调整管理员身份')).toBeNull();
        fireEvent.change(select, { target: { value: 'superadmin' } });
        fireEvent.click(screen.getByText('确定'));

        await waitFor(() => {
            expect(api.updateUser).toHaveBeenCalledWith(2, { role: 'superadmin' });
        });
    });

    it('sets the per-person inbox knowledge override through the API', async () => {
        renderUserManagement(['personnel:view', 'personnel:policy:manage', 'personnel:effective-access:view']);

        fireEvent.click(await screen.findByText('Agent A'));
        fireEvent.click(screen.getByRole('radio', { name: '单独关' }));

        await waitFor(() => {
            expect(api.setPermissionOverride).toHaveBeenCalledWith(2, 'knowledge:chat:use', 'deny');
        });
    });

    it('shows the current knowledge override and surfaces API errors', async () => {
        vi.mocked(api.getUsers).mockResolvedValue({
            users: [users[0], { ...users[1], permissionOverrides: [{ permissionKey: 'knowledge:chat:use', effect: 'grant' }] }],
            permissions: { canManage: false },
        });
        vi.mocked(api.setPermissionOverride).mockRejectedValueOnce(new Error('缺少前置权限 email:view'));
        renderUserManagement(['personnel:view', 'personnel:policy:manage']);

        fireEvent.click(await screen.findByText('Agent A'));
        expect(screen.getByRole('radio', { name: '单独开' }).getAttribute('aria-checked')).toBe('true');
        fireEvent.click(screen.getByRole('radio', { name: '跟随分组' }));

        expect(await screen.findByText('缺少前置权限 email:view')).toBeTruthy();
    });

    it('hides the override control for users without policy permission', async () => {
        renderUserManagement(['personnel:view']);

        fireEvent.click(await screen.findByText('Agent A'));
        expect(screen.queryByRole('radio', { name: '单独关' })).toBeNull();
    });

    it('filters the list by the disabled chip', async () => {
        vi.mocked(api.getUsers).mockResolvedValue({
            users: [users[0], { ...users[1], isActive: false }],
            permissions: { canManage: false },
        });
        renderUserManagement(['personnel:view']);

        await screen.findByText('Agent A');
        fireEvent.click(screen.getByRole('button', { name: /^已停用/ }));
        expect(screen.queryByText('Root')).toBeNull();
        expect(screen.getByText('Agent A')).toBeTruthy();
    });

    it('toggles support member allowEmailAssignment with version tracking, disable confirmation, and permission gating', async () => {
        const supportUser: UserInfo = {
            id: 27,
            username: 'support-s',
            displayName: 'Support S',
            role: 'agent',
            department: 'support',
            isActive: true,
        };
        const supportGroupWithEmailWrite: PersonnelGroup = {
            ...groups[1],
            memberCount: 1,
            permissions: [
                { key: 'email:view', tier: 'base' },
                { key: 'email:write', tier: 'base' },
            ],
        };
        let allowFlag = false;
        let authVersion = '5';
        vi.mocked(api.getUsers).mockResolvedValue({ users: [...users, supportUser], permissions: { canManage: true } });
        vi.mocked(api.getPersonnelGroups).mockResolvedValue({ groups: [groups[0], supportGroupWithEmailWrite] });
        vi.mocked(api.getAdditionalSupportAccesses).mockImplementation(async () => ({ accesses: [], authorizationVersion: authVersion }));
        vi.mocked(api.getPersonnelGroupMembers).mockImplementation(async groupId => ({
            members: groupId === '20'
                ? [{ userId: 27, position: null, allowEmailAssignment: allowFlag, user: supportUser }]
                : [{ userId: 2, position: 'member', allowEmailAssignment: false, user: users[1] }],
            authorizationVersion: authVersion,
        }));
        const setSpy = vi.spyOn(api, 'setUserEmailAssignment').mockImplementation(async (_id, payload) => {
            allowFlag = payload.enabled;
            authVersion = String(Number(authVersion) + 1);
            return {
                success: true,
                changed: true,
                userId: 27,
                allowEmailAssignment: allowFlag,
                authorizationVersion: authVersion,
            };
        });
        vi.spyOn(window, 'confirm').mockReturnValue(true);

        renderUserManagement(['personnel:view', 'personnel:membership:manage']);

        fireEvent.click(await screen.findByText('Support S'));
        const toggle = screen.getByRole('switch', { name: '允许被指派邮件' }) as HTMLInputElement;
        expect(toggle.checked).toBe(false);
        expect(toggle.disabled).toBe(false);

        // Enable
        fireEvent.click(toggle);
        await waitFor(() => {
            expect(setSpy).toHaveBeenCalledWith(27, {
                enabled: true,
                expectedAuthorizationVersion: '5',
            });
        });
        await waitFor(() => {
            expect((screen.getByRole('switch', { name: '允许被指派邮件' }) as HTMLInputElement).checked).toBe(true);
        });

        // Disable triggers confirmation explaining backlog handling
        fireEvent.click(screen.getByRole('switch', { name: '允许被指派邮件' }));
        expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('存量任务仍可继续处理'));
        await waitFor(() => {
            expect(setSpy).toHaveBeenCalledWith(27, {
                enabled: false,
                expectedAuthorizationVersion: '6',
            });
        });

        // When support group lacks email:write, switch is disabled with explanation
        cleanup();
        vi.mocked(api.getPersonnelGroups).mockResolvedValue({ groups });
        renderUserManagement(['personnel:view', 'personnel:membership:manage']);
        fireEvent.click(await screen.findByText('Support S'));
        expect((screen.getByRole('switch', { name: '允许被指派邮件' }) as HTMLInputElement).disabled).toBe(true);
        expect(screen.getByText(/需支持组具备邮件查看与处理权限后才可开启/)).toBeTruthy();
    });

    it('preserves each member response authorizationVersion separately and auto-refreshes on 409 conflict', async () => {
        const supportGroupWithEmailWrite: PersonnelGroup = {
            ...groups[1],
            memberCount: 1,
            permissions: [
                { key: 'email:view', tier: 'base' },
                { key: 'email:write', tier: 'base' },
            ],
        };
        const supportUser: UserInfo = {
            id: 27,
            username: 'support_s',
            displayName: 'Support S',
            role: 'agent',
            department: 'support',
            isActive: true,
        };
        vi.mocked(api.getUsers).mockResolvedValue({ users: [...users, supportUser], permissions: { canManage: true } });
        vi.mocked(api.getPersonnelGroups).mockResolvedValue({ groups: [groups[0], supportGroupWithEmailWrite] });
        // Mixed snapshot versions: additional accesses & CS group are at v11, while Support group was read at v10
        vi.mocked(api.getAdditionalSupportAccesses).mockResolvedValue({ accesses: [], authorizationVersion: '11' });
        let memberFetchCount = 0;
        vi.mocked(api.getPersonnelGroupMembers).mockImplementation(async groupId => {
            memberFetchCount += 1;
            if (groupId === '20') {
                return {
                    members: [{ userId: 27, position: null, allowEmailAssignment: false, user: supportUser }],
                    authorizationVersion: memberFetchCount <= 2 ? '10' : '12',
                };
            }
            return {
                members: [{ userId: 2, position: 'member', allowEmailAssignment: false, user: users[1] }],
                authorizationVersion: '11',
            };
        });

        const conflictError = Object.assign(new Error('版本冲突'), {
            status: 409,
            code: 'AUTHORIZATION_VERSION_CONFLICT',
        });
        const setEmailAssignSpy = vi.spyOn(api, 'setUserEmailAssignment').mockRejectedValueOnce(conflictError);
        const setAdditionalSpy = vi.mocked(api.setAdditionalSupportAccess);
        vi.spyOn(window, 'confirm').mockReturnValue(true);

        renderUserManagement(['personnel:view', 'personnel:membership:manage']);

        // 1. Toggle Support S -> MUST submit Support group's own version '10' (NOT '11'), and auto-refresh on 409
        fireEvent.click(await screen.findByText('Support S'));
        fireEvent.click(screen.getByRole('switch', { name: '允许被指派邮件' }));
        await waitFor(() => {
            expect(setEmailAssignSpy).toHaveBeenCalledWith(27, {
                enabled: true,
                expectedAuthorizationVersion: '10',
            });
        });
        expect(await screen.findByText(/人员设置已有变化，已自动刷新/)).toBeTruthy();
        await waitFor(() => {
            expect(memberFetchCount).toBeGreaterThanOrEqual(4);
        });

        // 2. Toggle CS additional support access -> MUST submit additionalAccesses' own version '11'
        fireEvent.click(screen.getByText('Agent A'));
        fireEvent.click(screen.getByRole('switch', { name: '兼支持组权限' }));
        await waitFor(() => {
            expect(setAdditionalSpy).toHaveBeenCalledWith(2, {
                enabled: true,
                expectedAuthorizationVersion: '11',
            });
        });
    });
});
