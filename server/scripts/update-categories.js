/**
 * Update Email Categories Script
 * 
 * This script updates the email categories in the database to match
 * the public MailFlow default categories.
 * 
 * Run: node server/scripts/update-categories.js
 */

require('dotenv').config();
const { EmailCategory, sequelize } = require('../models');

const NEW_CATEGORIES = [
    // 产品类问题 - 珊瑚红系
    { name: 'product_processing_issue', displayName: '（产品）处理失败', color: '#E74C3C', sortOrder: 1 },
    { name: 'product_quality_issue', displayName: '（产品）质量问题', color: '#E74C3C', sortOrder: 2 },
    { name: 'product_performance_issue', displayName: '（产品）性能问题', color: '#E74C3C', sortOrder: 3 },

    // 版权类问题 - 紫罗兰系
    { name: 'licensing_request', displayName: '（版权）授权咨询', color: '#9B59B6', sortOrder: 10 },

    // 账户类问题 - 翡翠绿系
    { name: 'account_subscription', displayName: '（账户）订阅付费', color: '#27AE60', sortOrder: 20 },
    { name: 'account_data_recovery', displayName: '（账户）数据恢复', color: '#27AE60', sortOrder: 21 },
    { name: 'account_transfer', displayName: '（账户）额度或订阅迁移', color: '#27AE60', sortOrder: 22 },
    { name: 'account_query', displayName: '（账户）账户查询/找回', color: '#3498DB', sortOrder: 23 },
    { name: 'account_abnormal', displayName: '（账户）账户异常', color: '#3498DB', sortOrder: 24 },
    { name: 'account_refund', displayName: '（账户）退款问题', color: '#3498DB', sortOrder: 25 },

    // 使用类问题 - 琥珀金系
    { name: 'usage_general_help', displayName: '（使用）通用使用咨询', color: '#F39C12', sortOrder: 30 },
    { name: 'usage_configuration_help', displayName: '（使用）配置调整咨询', color: '#F39C12', sortOrder: 31 },
    { name: 'usage_feature_request', displayName: '（使用）功能需求咨询', color: '#F39C12', sortOrder: 32 },
    { name: 'usage_bug_report', displayName: '（使用）问题反馈', color: '#E67E22', sortOrder: 33 },

    // 其他 - 灰色系
    { name: 'other_promotion', displayName: '（其他）推广/招聘邮件', color: '#95A5A6', sortOrder: 99 },
    { name: 'spam', displayName: '（其他）垃圾邮件', color: '#7F8C8D', sortOrder: 100 },
];

async function updateCategories() {
    try {
        console.log('[Update Categories] Starting...');

        // Connect to database
        await sequelize.authenticate();
        console.log('[Update Categories] Database connected');

        // Check current categories
        const currentCount = await EmailCategory.count();
        console.log(`[Update Categories] Current categories count: ${currentCount}`);

        if (currentCount > 0) {
            const confirm = process.argv.includes('--force');
            if (!confirm) {
                console.log('\n⚠️  Warning: Database already has categories.');
                console.log('This will DELETE all existing categories and create new ones.');
                console.log('Existing tickets will retain their category as plain text.');
                console.log('\nTo proceed, run: node server/scripts/update-categories.js --force\n');
                process.exit(0);
            }

            // Delete old categories
            console.log('[Update Categories] Deleting old categories...');
            await EmailCategory.destroy({ where: {} });
            console.log('[Update Categories] Old categories deleted');
        }

        // Create new categories
        console.log('[Update Categories] Creating new categories...');
        await EmailCategory.bulkCreate(NEW_CATEGORIES);
        console.log(`[Update Categories] Created ${NEW_CATEGORIES.length} new categories`);

        // List all categories
        const categories = await EmailCategory.findAll({
            order: [['sortOrder', 'ASC']]
        });

        console.log('\n✅ Categories updated successfully!\n');
        console.log('New categories:');
        categories.forEach(cat => {
            console.log(`  ${cat.sortOrder}. ${cat.displayName} (${cat.name})`);
        });

        process.exit(0);
    } catch (error) {
        console.error('[Update Categories] Error:', error);
        process.exit(1);
    }
}

updateCategories();
