const express = require('express');
const bcrypt = require('bcrypt');
const {
    User,
    EmployeeIdentity,
    Email,
    EmailTicket,
    PersonnelGroupMembership,
    PersonnelAdditionalGroupAccess,
    PersonnelPermissionOverride,
} = require('../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../middleware/auth');
const { requireSuperAdmin, requirePermission, PERMISSIONS, hasPermission } = require('../middleware/permissions');
const { PROCESSING_EVENT_TYPES, recordProcessingEvents } = require('../utils/processingEvents');
const { useInfrastructure } = require('../authorization/routeRegistry');
const personnelAuthorizationService = require('../authorization/personnelAuthorizationService');
const {
    getEmailAssignmentEligibilityForUser,
    resolveUserGroupSnapshot,
} = require('../services/emailAssignmentEligibility');

const router = express.Router();

// 所有路由需要认证
useInfrastructure(router, 'users.auth', 'Users router requires primary application authentication before route handlers.', authMiddleware);

function sendKnownPersonnelError(error, res) {
    if (!error?.status) return false;
    res.status(error.status).json({
        error: error.message,
        code: error.code || 'PERSONNEL_AUTHORIZATION_ERROR',
    });
    return true;
}

/**
 * GET /api/users
 * Get all users (excluding passwords)
 */
router.get('/', requirePermission('personnel:view'), async (req, res) => {
    try {
        const users = await User.findAll({
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId', 'isActive', 'createdAt', 'updatedAt'],
            order: [['createdAt', 'DESC']],
            include: [{ model: PersonnelPermissionOverride, as: 'permissionOverrides', attributes: ['permissionKey', 'effect'] }],
        });

        // 返回当前用户的权限信息，用于前端判断
        res.json({
            users,
            permissions: {
                canManage: hasPermission(req.user, PERMISSIONS.USER_MANAGE),
                canViewAIConfig: hasPermission(req.user, PERMISSIONS.AI_CONFIG_VIEW),
                canManageAIConfig: hasPermission(req.user, PERMISSIONS.AI_CONFIG_MANAGE),
            }
        });
    } catch (error) {
        console.error('[Users API] Get all error:', error);
        res.status(500).json({ error: '获取用户列表失败' });
    }
});

/**
 * GET /api/users/:id
 * Get single user by ID
 */
router.get('/:id', requirePermission('personnel:view'), async (req, res) => {
    try {
        const user = await User.findByPk(req.params.id, {
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'isActive', 'createdAt', 'updatedAt'],
            include: [{ model: PersonnelPermissionOverride, as: 'permissionOverrides', attributes: ['permissionKey', 'effect'] }],
        });

        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        res.json(user);
    } catch (error) {
        console.error('[Users API] Get one error:', error);
        res.status(500).json({ error: '获取用户信息失败' });
    }
});

/**
 * POST /api/users
 * Create new user (仅超级管理员)
 */
router.post('/', requireSuperAdmin, async (req, res) => {
    try {
        const { username, password, displayName, role, groupId, position } = req.body;

        // Validation
        if (!username || !password || !displayName) {
            return res.status(400).json({ error: '用户名、密码和显示名称为必填项' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: '密码长度至少6位' });
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        const user = await personnelAuthorizationService.createManualUserAccount({
            actorUserId: req.user.id,
            requestId: req.id || null,
            username,
            passwordHash: hashedPassword,
            displayName,
            role: role || 'agent',
            groupId,
            position,
        });

        console.log(`[Users API] Created user id=${user.id} role=${user.role}`);

        res.status(201).json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            createdAt: user.createdAt
        });
    } catch (error) {
        if (sendKnownPersonnelError(error, res)) return;
        console.error('[Users API] Create error:', error);
        res.status(500).json({ error: '创建用户失败' });
    }
});

/**
 * PUT /api/users/:id
 * Update user (仅超级管理员)
 */
router.put('/:id', requireSuperAdmin, async (req, res) => {
    try {
        const { displayName, role, groupId, position } = req.body;
        const userId = parseInt(req.params.id);

        const user = await personnelAuthorizationService.updateUserAccountLifecycle({
            actorUserId: req.user.id,
            requestId: req.id || null,
            userId,
            displayName,
            role,
            groupId,
            position,
        });

        console.log(`[Users API] Updated user id=${userId}`);

        res.json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            department: user.department,
            updatedAt: user.updatedAt
        });
    } catch (error) {
        if (sendKnownPersonnelError(error, res)) return;
        console.error('[Users API] Update error:', error);
        res.status(500).json({ error: '更新用户失败' });
    }
});

/**
 * DELETE /api/users/:id
 * Delete user (仅超级管理员)
 */
router.delete('/:id', requireSuperAdmin, async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        const result = await personnelAuthorizationService.disableUserAccount({
            actorUserId: req.user.id,
            requestId: req.id || null,
            targetUserId: userId,
        });

        console.log(`[Users API] Disabled user ${userId}`);

        res.json(result);
    } catch (error) {
        if (sendKnownPersonnelError(error, res)) return;
        console.error('[Users API] Delete error:', error);
        res.status(500).json({ error: '删除用户失败' });
    }
});

/**
 * POST /api/users/:id/reset-password
 * Reset user password
 */
router.post('/:id/reset-password', requireSuperAdmin, async (req, res) => {
    try {
        const { newPassword } = req.body;
        const userId = parseInt(req.params.id);

        if (!newPassword || newPassword.length < 6) {
            return res.status(400).json({ error: '新密码长度至少6位' });
        }

        const user = await User.findByPk(userId);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await user.update({ password: hashedPassword });

        console.log(`[Users API] Reset password for user id=${userId}`);

        res.json({ success: true, message: '密码已重置' });
    } catch (error) {
        console.error('[Users API] Reset password error:', error);
        res.status(500).json({ error: '重置密码失败' });
    }
});

/**
 * POST /api/users/merge
 * 合并用户账号
 * 将源用户的 employeeId 迁移到目标用户，并迁移关联数据后删除源用户
 */
router.post('/merge', requireSuperAdmin, async (req, res) => {
    try {
        const sourceUserId = Number(req.body.sourceUserId);
        const targetUserId = Number(req.body.targetUserId);

        // 参数验证
        if (!Number.isInteger(sourceUserId) || sourceUserId <= 0
            || !Number.isInteger(targetUserId) || targetUserId <= 0) {
            return res.status(400).json({ error: '请提供源用户ID和目标用户ID' });
        }

        if (sourceUserId === targetUserId) {
            return res.status(400).json({ error: '源用户和目标用户不能相同' });
        }

        // 不允许合并当前登录用户
        if (sourceUserId === req.user.id) {
            return res.status(400).json({ error: '不能合并当前登录的账户' });
        }

        const result = await personnelAuthorizationService.withAuthorizationMutation({
            actorUserId: req.user.id,
            requestId: req.id || null,
            action: 'personnel.account.merge',
            rootMutation: true,
            prepare: async ({ transaction }) => {
                const orderedUserIds = [sourceUserId, targetUserId].sort((left, right) => left - right);
                const lockedIdentities = await EmployeeIdentity.findAll({
                    where: { userId: { [Op.in]: orderedUserIds } },
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                    order: [['userId', 'ASC']],
                });
                const lockedUsers = await User.findAll({
                    where: { id: { [Op.in]: orderedUserIds } },
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                    order: [['id', 'ASC']],
                });
                const usersById = new Map(lockedUsers.map(user => [Number(user.id), user]));
                const identitiesByUserId = new Map(lockedIdentities.map(identity => [Number(identity.userId), identity]));
                const sourceUser = usersById.get(sourceUserId);
                const targetUser = usersById.get(targetUserId);

                if (!sourceUser) {
                    const error = new Error('源用户不存在');
                    error.status = 404;
                    error.code = 'SOURCE_USER_NOT_FOUND';
                    throw error;
                }

                if (!targetUser) {
                    const error = new Error('目标用户不存在');
                    error.status = 404;
                    error.code = 'TARGET_USER_NOT_FOUND';
                    throw error;
                }
                if (targetUser.isActive === false) {
                    const error = new Error('目标用户已停用');
                    error.status = 400;
                    error.code = 'TARGET_USER_INACTIVE';
                    throw error;
                }

                const sourceIdentity = identitiesByUserId.get(sourceUserId);
                const targetIdentity = identitiesByUserId.get(targetUserId);
                if (!sourceIdentity || sourceIdentity.state !== 'active') {
                    const error = new Error('源用户没有可合并的工号身份');
                    error.status = 400;
                    error.code = 'SOURCE_IDENTITY_NOT_ACTIVE';
                    throw error;
                }

                if (targetIdentity && targetIdentity.employeeId !== sourceIdentity.employeeId) {
                    const error = new Error('目标用户已绑定其他工号');
                    error.status = 400;
                    error.code = 'TARGET_IDENTITY_EXISTS';
                    throw error;
                }

                const sourceMembership = await PersonnelGroupMembership.findByPk(sourceUserId, {
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                });

                const sourceAdditionalAccesses = await PersonnelAdditionalGroupAccess.findAll({
                    where: {
                        userId: sourceUserId,
                        accessType: 'support_base',
                        isActive: true,
                    },
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                    order: [['id', 'ASC']],
                });

                const lockedSourceEmails = await Email.findAll({
                    where: { assignedTo: sourceUserId },
                    attributes: ['id', 'status', 'isReplied'],
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                    order: [['id', 'ASC']],
                    raw: true,
                });

                const lockedSourceTickets = await EmailTicket.findAll({
                    where: { assignedTo: sourceUserId },
                    attributes: ['id', 'emailId', 'status', 'assignedAt'],
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                    order: [['id', 'ASC']],
                    raw: true,
                });

                const hasPendingSourceEmail = lockedSourceEmails.some(
                    email => email.status !== 'resolved' && email.isReplied !== true
                );
                const hasPendingSourceTicket = lockedSourceTickets.some(
                    ticket => ticket.status !== 'resolved' && ticket.status !== 'closed'
                );

                const [sourceGroupSnapshot, targetEligibility] = await Promise.all([
                    resolveUserGroupSnapshot(sourceUserId, { transaction }),
                    getEmailAssignmentEligibilityForUser(targetUserId, { transaction }),
                ]);

                if ((hasPendingSourceEmail || hasPendingSourceTicket) && !targetEligibility.eligible) {
                    const error = new Error('目标账号当前不具备接收邮件指派资格，请先改派源账号未完成任务或为目标支持人员开启接单后再合并');
                    error.status = 409;
                    error.code = 'MERGE_TARGET_HAS_INELIGIBLE_PENDING_ASSIGNMENTS';
                    throw error;
                }

                const targetGroupSnapshot = targetEligibility.groupKind
                    ? { groupKind: targetEligibility.groupKind, groupId: targetEligibility.groupId }
                    : await resolveUserGroupSnapshot(targetUserId, { transaction });

                return {
                    context: {
                        sourceUser,
                        targetUser,
                        sourceIdentity,
                        sourceMembership,
                        sourceAdditionalAccesses,
                        lockedSourceEmails,
                        lockedSourceTickets,
                        sourceGroupSnapshot,
                        targetGroupSnapshot,
                    },
                    details: {
                        target: { type: 'user_merge', sourceUserId, targetUserId },
                        before: {
                            source: {
                                id: sourceUserId,
                                role: sourceUser.role,
                                isActive: sourceUser.isActive !== false,
                                employeeId: sourceUser.employeeId || null,
                                allowEmailAssignment: sourceMembership?.allowEmailAssignment === true,
                            },
                            target: {
                                id: targetUserId,
                                role: targetUser.role,
                                department: targetUser.department || null,
                                employeeId: targetUser.employeeId || null,
                                allowEmailAssignment: targetEligibility.allowEmailAssignment === true,
                            },
                        },
                        after: {
                            source: {
                                isActive: false,
                                employeeIdentityState: 'merged',
                                allowEmailAssignment: false,
                            },
                            target: {
                                employeeId: sourceIdentity.employeeId,
                                allowEmailAssignment: targetEligibility.allowEmailAssignment === true,
                            },
                            membershipRule: 'target_membership_preserved_source_membership_not_union',
                            additionalSupportAccessRule: 'source_access_revoked_target_access_preserved',
                            emailAssignmentRule: 'source_opt_in_cleared_target_opt_in_preserved',
                        },
                    },
                };
            },
            work: async ({ transaction, context }) => {
                const {
                    sourceUser,
                    targetUser,
                    sourceIdentity,
                    sourceMembership,
                    lockedSourceEmails,
                    lockedSourceTickets,
                    sourceGroupSnapshot,
                    targetGroupSnapshot,
                } = context;
                console.log(`[Users API] Merging user id=${sourceUserId} into id=${targetUserId}`);

                const employeeIdToMigrate = sourceIdentity.employeeId;

                if (sourceMembership && sourceMembership.allowEmailAssignment === true) {
                    await sourceMembership.update({
                        allowEmailAssignment: false,
                        updatedBy: req.user.id,
                    }, { transaction });
                }

                await personnelAuthorizationService.revokeAdditionalSupportAccessesForUser(
                    sourceUserId,
                    req.user.id,
                    transaction,
                    context.sourceAdditionalAccesses
                );

                // 1. 迁移已锁定的 Email.assignedTo（邮件分配记录）
                const lockedEmailIds = lockedSourceEmails.map(email => Number(email.id));
                let emailCount = 0;
                if (lockedEmailIds.length > 0) {
                    const [updatedEmails] = await Email.update(
                        { assignedTo: targetUserId },
                        { where: { id: { [Op.in]: lockedEmailIds }, assignedTo: sourceUserId }, transaction }
                    );
                    emailCount = updatedEmails;
                }
                console.log(`[Users API] Migrated ${emailCount} emails`);

                // 2. 迁移已锁定的 EmailTicket.assignedTo（保留原 assignedAt，不伪造新指派日期）
                const lockedTicketIds = lockedSourceTickets.map(ticket => Number(ticket.id));
                let ticketCount = 0;
                if (lockedTicketIds.length > 0) {
                    const [updatedTickets] = await EmailTicket.update(
                        { assignedTo: targetUserId },
                        { where: { id: { [Op.in]: lockedTicketIds }, assignedTo: sourceUserId }, transaction }
                    );
                    ticketCount = updatedTickets;
                }
                console.log(`[Users API] Migrated ${ticketCount} tickets`);

                const mergeEventAt = new Date();
                const mergeEventMetadata = {
                    assigneeId: targetUserId,
                    previousAssigneeId: sourceUserId,
                    source: 'user_merge',
                    assignmentKind: 'identity_merge',
                    previousAssigneeGroupKind: sourceGroupSnapshot.groupKind,
                    previousAssigneeGroupId: sourceGroupSnapshot.groupId,
                    assigneeGroupKind: targetGroupSnapshot.groupKind,
                    assigneeGroupId: targetGroupSnapshot.groupId,
                };
                const coveredEmailIds = new Set();

                if (lockedSourceTickets.length > 0) {
                    const ticketsByEmailId = new Map();
                    for (const ticket of lockedSourceTickets) {
                        const emailId = Number(ticket.emailId);
                        if (!ticketsByEmailId.has(emailId)) {
                            ticketsByEmailId.set(emailId, []);
                        }
                        ticketsByEmailId.get(emailId).push(Number(ticket.id));
                    }

                    for (const [emailId, ticketIds] of ticketsByEmailId.entries()) {
                        coveredEmailIds.add(emailId);
                        await recordProcessingEvents({
                            emailId,
                            ticketIds,
                            actorUserId: req.user?.id ?? null,
                            eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                            eventAt: mergeEventAt,
                            metadata: mergeEventMetadata,
                            transaction,
                        });
                    }
                }

                for (const email of lockedSourceEmails) {
                    const emailId = Number(email.id);
                    if (coveredEmailIds.has(emailId)) continue;
                    coveredEmailIds.add(emailId);
                    await recordProcessingEvents({
                        emailId,
                        actorUserId: req.user?.id ?? null,
                        eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                        eventAt: mergeEventAt,
                        metadata: mergeEventMetadata,
                        transaction,
                    });
                }

                const now = new Date();
                await sourceIdentity.update({
                    state: 'merged',
                    userId: null,
                    mergedIntoUserId: targetUserId,
                }, { transaction });

                // The immutable identity is already tombstoned before moving this legacy display field.
                await sourceUser.update({ employeeId: null }, { transaction });

                await targetUser.update({ employeeId: employeeIdToMigrate }, { transaction });
                await sourceUser.update({ isActive: false, deactivatedAt: now, deactivatedBy: req.user.id }, { transaction });
                await personnelAuthorizationService.assertLoginCapableSuperadminRemains(transaction);

                return {
                    sourceUser,
                    targetUser,
                    employeeIdToMigrate,
                    emailCount,
                    ticketCount,
                };
            },
        });

        console.log(`[Users API] Merge completed: sourceId=${sourceUserId} targetId=${targetUserId}`);

        res.json({
            success: true,
            message: `已将 ${result.sourceUser.displayName} 合并到 ${result.targetUser.displayName}，迁移了 ${result.emailCount} 封邮件、${result.ticketCount} 个工单`,
            targetUser: {
                id: result.targetUser.id,
                username: result.targetUser.username,
                displayName: result.targetUser.displayName,
                role: result.targetUser.role,
                employeeId: result.employeeIdToMigrate
            },
            migratedEmails: result.emailCount,
            migratedTickets: result.ticketCount
        });
    } catch (error) {
        if (sendKnownPersonnelError(error, res)) return;
        console.error('[Users API] Merge error:', error);
        res.status(500).json({ error: '合并用户失败' });
    }
});

module.exports = router;
