const { Sequelize, DataTypes } = require('sequelize');
const bcrypt = require('bcrypt');
if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();
const { encrypt, decrypt } = require('./utils/crypto');
const {
    buildAccountExternalCode,
} = require('./utils/externalAccounts');

const isProduction = process.env.NODE_ENV === 'production';
const dbPassword = process.env.DB_PASSWORD || (!isProduction ? 'mailflow_dev_password' : null);
if (!dbPassword) {
    throw new Error('DB_PASSWORD environment variable is required in production');
}

function parsePositiveInteger(value, fallback) {
    const parsed = Number.parseInt(String(value || ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const databaseOptions = {
    dialect: process.env.DB_DIALECT || 'postgres',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME || 'mailflow',
    username: process.env.DB_USER || 'mailflow',
    password: dbPassword,
    logging: false,
};

const budget = require('./services/processRole').processBudget();
// Initialize PostgreSQL database
const sequelize = new Sequelize({
    ...databaseOptions,
    pool: {
        max: budget[0],
        min: 0,
        acquire: 30000,
        idle: 10000,
        evict: 10000,
    },
});

// Long-lived advisory locks must not consume the request/query pool.
const sourceMutationSequelize = new Sequelize({
    ...databaseOptions,
    dialectOptions: {
        application_name: 'mailflow-source-mutation-locks',
    },
    pool: {
        max: budget[1],
        min: 0,
        acquire: parsePositiveInteger(process.env.DB_SOURCE_LOCK_POOL_ACQUIRE_MS, 120000),
        idle: 10000,
    },
});

// Per-send advisory locks use their own pool so a slow SMTP request cannot
// exhaust either the query pool or the mailbox source-lock pool.
const outboundSendLockSequelize = new Sequelize({
    ...databaseOptions,
    dialectOptions: {
        application_name: 'mailflow-outbound-send-locks',
    },
    pool: {
        max: budget[2],
        min: 0,
        acquire: parsePositiveInteger(process.env.DB_OUTBOUND_SEND_LOCK_POOL_ACQUIRE_MS, 120000),
        idle: 10000,
    },
});

const notificationLockSequelize = new Sequelize({
    ...databaseOptions,
    dialectOptions: { application_name: 'mailflow-notification-locks' },
    pool: { max: budget[3], min: 0, acquire: 1000, idle: 10000 },
});

// Model definitions by domain, then associations in one place.
const { observeDatabase } = require('./services/runtimeMetrics');
for (const [name, pool] of Object.entries({ sequelize, sourceMutationSequelize, outboundSendLockSequelize, notificationLockSequelize })) {
    observeDatabase(pool, name);
}

const definitions = {
    ...require('./models/mail')({ sequelize, DataTypes, encrypt, decrypt }),
    ...require('./models/usersPersonnel')({ sequelize, DataTypes }),
    ...require('./models/knowledge')({ sequelize, DataTypes }),
    ...require('./models/aiSuggestions')({ sequelize, DataTypes }),
    ...require('./models/botNotifications')({ sequelize, DataTypes }),
    ...require('./models/qualityReview')({ sequelize, DataTypes }),
    ...require('./models/analyticsOther')({ sequelize, DataTypes }),
};

require('./models/associations')(definitions);

const { MailAccount, EmailCategory, User } = definitions;

const DEFAULT_EMAIL_CATEGORIES = Object.freeze([
    // System / fallback categories
    { name: 'uncategorized', displayName: '未分类', color: '#95A5A6', sortOrder: 0, isActive: false },
    { name: 'duplicate', displayName: '（系统）重复邮件', color: '#95A5A6', sortOrder: 0, isActive: false },

    // Product / technical issues
    { name: 'product_bug', displayName: '（产品）功能异常 / Bug', color: '#E74C3C', sortOrder: 1 },
    { name: 'product_performance', displayName: '（产品）性能与稳定性', color: '#E74C3C', sortOrder: 2 },
    { name: 'product_feature', displayName: '（产品）功能建议', color: '#E67E22', sortOrder: 3 },

    // Billing & account issues
    { name: 'account_subscription', displayName: '（账户）订阅与计费', color: '#27AE60', sortOrder: 20 },
    { name: 'account_refund', displayName: '（账户）退款申请', color: '#3498DB', sortOrder: 21 },
    { name: 'account_access', displayName: '（账户）登录与账号异常', color: '#3498DB', sortOrder: 22 },
    { name: 'account_data', displayName: '（账户）数据查询与恢复', color: '#27AE60', sortOrder: 23 },

    // Usage & consultation
    { name: 'usage_consultation', displayName: '（使用）产品使用咨询', color: '#F39C12', sortOrder: 30 },
    { name: 'business_cooperation', displayName: '（商务）合作与授权', color: '#9B59B6', sortOrder: 40 },

    // Other
    { name: 'other_promotion', displayName: '（其他）推广/通知邮件', color: '#95A5A6', sortOrder: 99 },
    { name: 'spam', displayName: '（其他）垃圾邮件', color: '#7F8C8D', sortOrder: 100 },
]);

async function ensureBootstrapAdmin(env = process.env) {
    const username = String(env.BOOTSTRAP_ADMIN_USERNAME || '').trim();
    const password = String(env.BOOTSTRAP_ADMIN_PASSWORD || '');
    const displayName = String(env.BOOTSTRAP_ADMIN_DISPLAY_NAME || 'Administrator').trim() || 'Administrator';

    if (!username || !password) {
        return { created: false, reason: 'not_configured' };
    }

    if (password.length < 6) {
        throw new Error('BOOTSTRAP_ADMIN_PASSWORD must be at least 6 characters');
    }

    const userCount = await User.count();
    if (userCount > 0) {
        return { created: false, reason: 'users_exist' };
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const created = await User.create({
        username,
        password: hashedPassword,
        displayName,
        role: 'superadmin',
        department: null,
        isActive: true,
    });
    console.log(`[Database] Bootstrap superadmin created: id=${created.id}`);
    return { created: true, userId: created.id };
}

async function ensureMailAccountExternalCodes() {
    const accounts = await MailAccount.findAll({
        order: [['id', 'ASC']],
    });

    for (const account of accounts) {
        if (account.externalCode) {
            continue;
        }

        const externalCode = await buildAccountExternalCode({
            accountId: account.id,
            email: account.email,
            requestedCode: account.externalCode,
            excludeAccountId: account.id,
            findAccountByCode: (candidate) => MailAccount.findOne({ where: { externalCode: candidate } }),
        });

        await account.update({ externalCode });
    }
}

async function synchronizeDatabaseSchema() {
    if (isProduction) {
        if (process.env.DB_SCHEMA_SYNC && process.env.DB_SCHEMA_SYNC !== 'none') {
            console.warn('[Database] DB_SCHEMA_SYNC is ignored in production; automatic schema sync is disabled');
        }
        await sequelize.authenticate();
        console.log('[Database] Connection authenticated; automatic schema sync disabled in production');
        return;
    }

    const syncMode = process.env.DB_SCHEMA_SYNC || 'none';
    if (syncMode === 'none') {
        await sequelize.authenticate();
        console.log('[Database] Connection authenticated; schema sync disabled by DB_SCHEMA_SYNC=none');
        return;
    }

    throw new Error(`DB_SCHEMA_SYNC=${syncMode} is not supported; use explicit migrations and DB_SCHEMA_SYNC=none`);
}

async function initDatabase({ readOnly = false } = {}) {
    try {
        if (process.env.BOT_NOTIFICATION_ENABLED === 'true') {
            await require('./services/botNotification/schemaGuard').assertNotificationSchema(sequelize);
        }
        await synchronizeDatabaseSchema();
        if (readOnly) return;
        await ensureMailAccountExternalCodes();
        console.log('[Database] Mail account external codes synchronized');

        await ensureBootstrapAdmin();

        const existing = await EmailCategory.findAll({ attributes: ['name'], raw: true });
        const existingNames = new Set(existing.map(r => r.name));
        const missingCategories = DEFAULT_EMAIL_CATEGORIES.filter(c => !existingNames.has(c.name));

        if (missingCategories.length > 0) {
            await EmailCategory.bulkCreate(missingCategories);
            console.log(`[Database] Default email categories added: ${missingCategories.length}`);
        }
    } catch (error) {
        console.error('[Database] Initialization error:', error);
        throw error;
    }
}

module.exports = {
    ...definitions,
    sequelize,
    sourceMutationSequelize,
    outboundSendLockSequelize,
    notificationLockSequelize,
    DEFAULT_EMAIL_CATEGORIES,
    ensureBootstrapAdmin,
    ensureMailAccountExternalCodes,
    initDatabase,
    synchronizeDatabaseSchema,
};
