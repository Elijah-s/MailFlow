/**
 * 密码加密迁移脚本
 * 
 * 用于将数据库中可能存在的明文密码迁移为 bcrypt 加密格式。
 * 
 * 使用方式：
 *   cd server && node scripts/migrate-passwords.js
 */

require('dotenv').config();
const bcrypt = require('bcrypt');
const { User, sequelize } = require('../models');

const SALT_ROUNDS = 10;

async function migratePasswords() {
    console.log('[Migration] Starting password migration...');

    try {
        // 确保数据库连接
        await sequelize.authenticate();
        console.log('[Migration] Database connected');

        // 获取所有用户
        const users = await User.findAll();
        console.log(`[Migration] Found ${users.length} users`);

        let migratedCount = 0;
        let skippedCount = 0;

        for (const user of users) {
            // 检查密码是否已经是 bcrypt 格式（以 $2 开头）
            if (user.password.startsWith('$2')) {
                console.log(`[Migration] Skipped: ${user.username} (already hashed)`);
                skippedCount++;
                continue;
            }

            // 加密明文密码
            const hashedPassword = await bcrypt.hash(user.password, SALT_ROUNDS);
            await user.update({ password: hashedPassword });

            console.log(`[Migration] Migrated: ${user.username}`);
            migratedCount++;
        }

        console.log('\n[Migration] ========== Summary ==========');
        console.log(`[Migration] Total users: ${users.length}`);
        console.log(`[Migration] Migrated: ${migratedCount}`);
        console.log(`[Migration] Skipped (already hashed): ${skippedCount}`);
        console.log('[Migration] Password migration completed!');

    } catch (error) {
        console.error('[Migration] Error:', error);
        process.exit(1);
    } finally {
        await sequelize.close();
    }
}

migratePasswords();
