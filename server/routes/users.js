const express = require('express');
const bcrypt = require('bcrypt');
const { User, Email, EmailTicket, sequelize } = require('../models');
const { authMiddleware } = require('../middleware/auth');
const { requireSuperAdmin, PERMISSIONS, hasPermission } = require('../middleware/permissions');
const { PROCESSING_EVENT_TYPES, recordProcessingEvents } = require('../utils/processingEvents');

const router = express.Router();

// 所有路由需要认证
router.use(authMiddleware);

/**
 * GET /api/users
 * Get all users (excluding passwords)
 */
router.get('/', async (req, res) => {
    try {
        const users = await User.findAll({
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId', 'createdAt', 'updatedAt'],
            order: [['createdAt', 'DESC']]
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
router.get('/:id', async (req, res) => {
    try {
        const user = await User.findByPk(req.params.id, {
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'createdAt', 'updatedAt']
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
        const { username, password, displayName, role, department } = req.body;

        // Validation
        if (!username || !password || !displayName) {
            return res.status(400).json({ error: '用户名、密码和显示名称为必填项' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: '密码长度至少6位' });
        }

        // Check if username already exists
        const existing = await User.findOne({ where: { username } });
        if (existing) {
            return res.status(400).json({ error: '用户名已存在' });
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        const user = await User.create({
            username,
            password: hashedPassword,
            displayName,
            role: role || 'agent',
            department: department === 'superadmin' ? null : (department || 'agent')
        });

        console.log(`[Users API] Created user: ${username} (${role || 'agent'})`);

        res.status(201).json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            createdAt: user.createdAt
        });
    } catch (error) {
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
        const { displayName, role, department } = req.body;
        const userId = parseInt(req.params.id);

        const user = await User.findByPk(userId);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        // 防止超级管理员降级自己
        if (userId === req.user.id && role && role !== 'superadmin') {
            return res.status(400).json({ error: '不能更改自己的超级管理员角色' });
        }

        const updates = {};
        if (displayName) updates.displayName = displayName;
        if (role) updates.role = role;
        if (department !== undefined) {
            // 'superadmin' 不是有效的 department enum 值，置为 null
            updates.department = department === 'superadmin' ? null : department;
        }

        await user.update(updates);

        console.log(`[Users API] Updated user ${userId}: ${JSON.stringify(updates)}`);

        res.json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            department: user.department,
            updatedAt: user.updatedAt
        });
    } catch (error) {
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

        // Prevent admin from deleting themselves
        if (userId === req.user.id) {
            return res.status(400).json({ error: '不能删除当前登录的账户' });
        }

        const user = await User.findByPk(userId);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        await user.destroy();

        console.log(`[Users API] Deleted user ${userId} (${user.username})`);

        res.json({ success: true, message: '用户已删除' });
    } catch (error) {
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

        console.log(`[Users API] Reset password for user ${userId} (${user.username})`);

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
    const transaction = await sequelize.transaction();

    try {
        const { sourceUserId, targetUserId } = req.body;

        // 参数验证
        if (!sourceUserId || !targetUserId) {
            await transaction.rollback();
            return res.status(400).json({ error: '请提供源用户ID和目标用户ID' });
        }

        if (sourceUserId === targetUserId) {
            await transaction.rollback();
            return res.status(400).json({ error: '源用户和目标用户不能相同' });
        }

        // 查找源用户和目标用户
        const sourceUser = await User.findByPk(sourceUserId, { transaction });
        const targetUser = await User.findByPk(targetUserId, { transaction });

        if (!sourceUser) {
            await transaction.rollback();
            return res.status(404).json({ error: '源用户不存在' });
        }

        if (!targetUser) {
            await transaction.rollback();
            return res.status(404).json({ error: '目标用户不存在' });
        }

        // 不允许合并当前登录用户
        if (sourceUserId === req.user.id) {
            await transaction.rollback();
            return res.status(400).json({ error: '不能合并当前登录的账户' });
        }

        // 检查源用户是否有 employeeId（SSO 用户）
        if (!sourceUser.employeeId) {
            await transaction.rollback();
            return res.status(400).json({ error: '源用户没有绑定工号，无需合并' });
        }

        // 检查目标用户是否已有 employeeId（冲突）
        if (targetUser.employeeId && targetUser.employeeId !== sourceUser.employeeId) {
            await transaction.rollback();
            return res.status(400).json({ error: '目标用户已绑定其他工号' });
        }

        console.log(`[Users API] Merging user ${sourceUserId} (${sourceUser.username}) into ${targetUserId} (${targetUser.username})`);

        // 保存要迁移的 employeeId
        const employeeIdToMigrate = sourceUser.employeeId;

        // 1. 迁移 Email.assignedTo（邮件分配记录）
        const [emailCount] = await Email.update(
            { assignedTo: targetUserId },
            { where: { assignedTo: sourceUserId }, transaction }
        );
        console.log(`[Users API] Migrated ${emailCount} emails`);

        const affectedTickets = await EmailTicket.findAll({
            where: { assignedTo: sourceUserId },
            attributes: ['id', 'emailId'],
            transaction,
            raw: true,
        });

        // 2. 迁移 EmailTicket.assignedTo（工单分配记录）
        const [ticketCount] = await EmailTicket.update(
            { assignedTo: targetUserId },
            { where: { assignedTo: sourceUserId }, transaction }
        );
        console.log(`[Users API] Migrated ${ticketCount} tickets`);

        if (affectedTickets.length > 0) {
            const ticketsByEmailId = new Map();
            for (const ticket of affectedTickets) {
                const emailId = Number(ticket.emailId);
                if (!ticketsByEmailId.has(emailId)) {
                    ticketsByEmailId.set(emailId, []);
                }
                ticketsByEmailId.get(emailId).push(Number(ticket.id));
            }

            for (const [emailId, ticketIds] of ticketsByEmailId.entries()) {
                await recordProcessingEvents({
                    emailId,
                    ticketIds,
                    actorUserId: req.user?.id ?? null,
                    eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                    eventAt: new Date(),
                    metadata: {
                        assigneeId: targetUserId,
                        previousAssigneeId: sourceUserId,
                        source: 'user_merge',
                    },
                    transaction,
                });
            }
        }

        // 3. 先从源用户清除 employeeId（避免唯一约束冲突）
        await sourceUser.update({ employeeId: null }, { transaction });

        // 4. 将 employeeId 更新到目标用户
        await targetUser.update({ employeeId: employeeIdToMigrate }, { transaction });

        // 5. 删除源用户
        await sourceUser.destroy({ transaction });

        // 提交事务
        await transaction.commit();


        console.log(`[Users API] Merge completed: ${sourceUser.username} -> ${targetUser.username}`);

        res.json({
            success: true,
            message: `已将 ${sourceUser.displayName} 合并到 ${targetUser.displayName}，迁移了 ${emailCount} 封邮件、${ticketCount} 个工单`,
            targetUser: {
                id: targetUser.id,
                username: targetUser.username,
                displayName: targetUser.displayName,
                role: targetUser.role,
                employeeId: employeeIdToMigrate
            },
            migratedEmails: emailCount,
            migratedTickets: ticketCount
        });
    } catch (error) {
        await transaction.rollback();
        console.error('[Users API] Merge error:', error);
        res.status(500).json({ error: '合并用户失败' });
    }
});

module.exports = router;
