const { Sequelize, DataTypes } = require('sequelize');
const bcrypt = require('bcrypt');
require('dotenv').config();
const { encrypt, decrypt } = require('./utils/crypto');

const isProduction = process.env.NODE_ENV === 'production';
const dbPassword = process.env.DB_PASSWORD || process.env.POSTGRES_PASSWORD || (!isProduction ? 'change_me_local_database_password' : null);
if (!dbPassword) {
    throw new Error('DB_PASSWORD environment variable is required in production');
}

// Initialize PostgreSQL database
const sequelize = new Sequelize({
    dialect: process.env.DB_DIALECT || 'postgres',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME || 'mailflow',
    username: process.env.DB_USER || 'mailflow',
    password: dbPassword,
    logging: false, // Set to console.log to see SQL queries
    pool: {
        max: 5,
        min: 0,
        acquire: 30000,
        idle: 10000
    },
});

// User Model
const User = sequelize.define('User', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    username: {
        type: DataTypes.STRING,
        allowNull: false,
        unique: true,
    },
    password: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    role: {
        type: DataTypes.ENUM('superadmin', 'admin', 'agent'),
        allowNull: false,
        defaultValue: 'agent',
        comment: '角色：superadmin=超级管理员, admin=管理员, agent=处理人员',
    },
    department: {
        type: DataTypes.ENUM('operations', 'support', 'agent'),
        allowNull: true,
        defaultValue: 'agent',
        comment: '分组：operations=运营组, support=支持组, agent=处理组',
    },
    displayName: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    avatar: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: '用户头像 URL 路径',
    },
});

// MailAccount Model
const MailAccount = sequelize.define('MailAccount', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    email: {
        type: DataTypes.STRING,
        allowNull: false,
        unique: true,
    },
    imapHost: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    imapPort: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 993,
    },
    smtpHost: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    smtpPort: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 465,
    },
    username: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    password: {
        type: DataTypes.STRING,
        allowNull: false,
        // Password is encrypted at rest using AES-256-GCM
        get() {
            const encryptedValue = this.getDataValue('password');
            return decrypt(encryptedValue); // Returns plaintext for use, handles unencrypted for backwards compat
        },
        set(value) {
            // Encrypt password before storing
            this.setDataValue('password', encrypt(value));
        },
    },
    isActive: {
        type: DataTypes.BOOLEAN,
        defaultValue: true,
    },
    folders: {
        type: DataTypes.TEXT, // JSON array of folder names
        allowNull: true,
        get() {
            const value = this.getDataValue('folders');
            return value ? JSON.parse(value) : [];
        },
        set(value) {
            this.setDataValue('folders', JSON.stringify(value));
        },
    },
});

// Email Model
const Email = sequelize.define('Email', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    messageId: {
        type: DataTypes.STRING,
        allowNull: false,
        unique: true,
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    folder: {
        type: DataTypes.STRING, // Support any folder name (including Chinese)
        allowNull: false,
        defaultValue: 'INBOX',
    },
    from: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    fromName: {
        type: DataTypes.STRING,
    },
    to: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    cc: {
        type: DataTypes.TEXT, // Store as comma-separated string
        allowNull: true,
    },
    bcc: {
        type: DataTypes.TEXT, // Store as comma-separated string
        allowNull: true,
    },
    subject: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    body: {
        type: DataTypes.TEXT,
    },
    htmlBody: {
        type: DataTypes.TEXT,
    },
    preview: {
        type: DataTypes.STRING(200),
    },
    receivedAt: {
        type: DataTypes.DATE,
        allowNull: false,
    },
    isRead: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
    },
    hasAttachment: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
    },
    attachments: {
        type: DataTypes.TEXT, // JSON array: [{ filename, path, size, type }]
        get() {
            const val = this.getDataValue('attachments');
            return val ? JSON.parse(val) : [];
        },
        set(val) {
            this.setDataValue('attachments', JSON.stringify(val));
        }
    },
    status: {
        type: DataTypes.ENUM('pending', 'assigned', 'resolved'),
        defaultValue: 'pending',
    },
    category: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    handlingStatus: {
        type: DataTypes.ENUM('replied_closed', 'replied_followup', 'pending_verification', 'on_hold'),
        allowNull: true,
    },
    isReplied: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
    },
    isForwarded: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
        comment: '是否已转发',
    },
    assignedTo: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    // Reply-related fields
    replyTo: {
        type: DataTypes.INTEGER,
        allowNull: true,
        // Note: No foreign key constraint to avoid Sequelize alter issues
        // The column stores the ID of the email being replied to
    },
    sentBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    sentAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    direction: {
        type: DataTypes.ENUM('incoming', 'outgoing'),
        defaultValue: 'incoming',
    },
    imapUid: {
        type: DataTypes.INTEGER,
        allowNull: true,
    },
    notes: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    // AI 垃圾邮件分析字段
    spamAnalyzed: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
        comment: '是否已进行AI垃圾邮件分析'
    },
    spamAnalysisResult: {
        type: DataTypes.JSONB,
        allowNull: true,
        comment: 'AI分析结果 {isLegitimate, confidence, reason, analyzedAt}'
    },
    // 支付争议信息（来自外部争议查询接口）
    disputeInfo: {
        type: DataTypes.JSONB,
        allowNull: true,
        comment: '争议退款信息 { hasDispute, totalAmount, orderCount, latestDisputeAt, orders, checkedAt }'
    },
}, {
    indexes: [
        { fields: ['accountId'], name: 'email_account_id_idx' },
        { fields: ['messageId'], unique: true, name: 'email_message_id_unique_idx' },
        { fields: ['receivedAt'], name: 'email_received_at_idx' },
        { fields: ['status'], name: 'email_status_idx' },
        { fields: ['isRead'], name: 'email_is_read_idx' },
        { fields: ['assignedTo'], name: 'email_assigned_to_idx' },
        { fields: ['folder'], name: 'email_folder_idx' },
        // Composite indexes for common queries
        { fields: ['accountId', 'folder'], name: 'email_account_folder_idx' },
        { fields: ['status', 'assignedTo'], name: 'email_status_assigned_idx' }
    ]
});

// TranslationCache Model - 翻译结果共享缓存（跨设备）
const TranslationCache = sequelize.define('TranslationCache', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    cacheKey: {
        type: DataTypes.STRING(255),
        allowNull: false,
        unique: true,
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    providerId: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    model: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    targetLanguage: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'zh-CN',
    },
    sourceHash: {
        type: DataTypes.STRING(64),
        allowNull: false,
    },
    isStructured: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
    },
    translation: {
        type: DataTypes.TEXT, // JSON string or plain string
        allowNull: false,
    },
    expiresAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
}, {
    indexes: [
        { fields: ['cacheKey'], unique: true, name: 'translation_cache_key_unique_idx' },
        { fields: ['emailId'], name: 'translation_cache_email_id_idx' },
        { fields: ['sourceHash'], name: 'translation_cache_source_hash_idx' },
        { fields: ['expiresAt'], name: 'translation_cache_expires_at_idx' },
    ],
});

// TranslationJob Model - 异步翻译任务（用于避免 Nginx 超时导致前端无法翻译）
const TranslationJob = sequelize.define('TranslationJob', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    type: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'body', // body | subject
    },
    status: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'queued', // queued | running | retrying | succeeded | failed
    },
    force: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
    },
    usedFallback: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
        comment: '是否使用了备用服务商完成翻译'
    },
    simple: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
    },
    attempts: {
        type: DataTypes.INTEGER,
        defaultValue: 0,
    },
    maxAttempts: {
        type: DataTypes.INTEGER,
        defaultValue: 5,
    },
    nextRunAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    startedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    finishedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    error: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    providerId: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    model: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    targetLanguage: {
        type: DataTypes.STRING(20),
        allowNull: true,
    },
    sourceHash: {
        type: DataTypes.STRING(64),
        allowNull: true,
    },
    isStructured: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
    },
    sourceText: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    translation: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
}, {
    indexes: [
        { fields: ['emailId'], name: 'translation_job_email_id_idx' },
        { fields: ['status'], name: 'translation_job_status_idx' },
        { fields: ['nextRunAt'], name: 'translation_job_next_run_at_idx' },
        { fields: ['type'], name: 'translation_job_type_idx' },
    ],
});

// Associations
Email.belongsTo(MailAccount, { foreignKey: 'accountId' });
Email.belongsTo(User, { foreignKey: 'assignedTo', as: 'assignee' });
Email.belongsTo(User, { foreignKey: 'sentBy', as: 'sender' }); // For outgoing emails
MailAccount.hasMany(Email, { foreignKey: 'accountId' });
User.hasMany(Email, { foreignKey: 'assignedTo' });
User.hasMany(Email, {
    foreignKey: 'accountId',
});

// EmailCategory Model - 问题类型配置
const EmailCategory = sequelize.define('EmailCategory', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    name: {
        type: DataTypes.STRING(100),
        allowNull: false,
        unique: true,
    },
    displayName: {
        type: DataTypes.STRING(100),
        allowNull: false,
    },
    color: {
        type: DataTypes.STRING(20),
        allowNull: true,
    },
    icon: {
        type: DataTypes.STRING(50),
        allowNull: true,
    },
    sortOrder: {
        type: DataTypes.INTEGER,
        defaultValue: 0,
    },
    isActive: {
        type: DataTypes.BOOLEAN,
        defaultValue: true,
    },
});

// EmailTicket Model - 邮件工单
const EmailTicket = sequelize.define('EmailTicket', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    category: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    priority: {
        type: DataTypes.STRING(20),
        defaultValue: 'normal', // low, normal, high, urgent
    },
    assignedTo: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    status: {
        type: DataTypes.STRING(50),
        defaultValue: 'open', // open, in_progress, resolved, closed
    },
    receivedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    assignedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    resolvedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    closedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    responseTime: {
        type: DataTypes.INTEGER, // minutes
        allowNull: true,
    },
    resolutionTime: {
        type: DataTypes.INTEGER, // minutes
        allowNull: true,
    },
    notes: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
});

// EmailTicketAssignment Model - 工单指派日志（用于客服统计口径）
const EmailTicketAssignment = sequelize.define('EmailTicketAssignment', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    ticketId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'EmailTickets',
            key: 'id',
        },
        onDelete: 'CASCADE',
    },
    assigneeId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    assignedByUserId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    assignedAt: {
        type: DataTypes.DATE,
        allowNull: false,
    },
});

// Define relationships
EmailTicket.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
EmailTicket.belongsTo(User, { foreignKey: 'assignedTo', as: 'assignee' });
Email.hasMany(EmailTicket, { foreignKey: 'emailId', as: 'tickets' });

EmailTicketAssignment.belongsTo(EmailTicket, { foreignKey: 'ticketId', as: 'ticket' });
EmailTicketAssignment.belongsTo(User, { foreignKey: 'assigneeId', as: 'assignee' });
EmailTicketAssignment.belongsTo(User, { foreignKey: 'assignedByUserId', as: 'assignedBy' });

EmailTicket.hasMany(EmailTicketAssignment, { foreignKey: 'ticketId', as: 'assignments' });

// AuditLog Model - for tracking security-relevant events
const AuditLog = sequelize.define('AuditLog', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    action: {
        type: DataTypes.STRING,
        allowNull: false,
        comment: 'Action type: login_success, login_failure, password_change, account_created, config_change, etc.',
    },
    userId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: 'User who performed the action (null for anonymous/login failures)',
    },
    username: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: 'Username (captured for login attempts by anonymous users)',
    },
    ipAddress: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: 'IP address of the requester',
    },
    userAgent: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: 'User agent string',
    },
    details: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'Additional details in JSON format',
        get() {
            const value = this.getDataValue('details');
            if (!value) return null;
            try {
                return JSON.parse(value);
            } catch {
                return value;
            }
        },
        set(value) {
            if (typeof value === 'object') {
                this.setDataValue('details', JSON.stringify(value));
            } else {
                this.setDataValue('details', value);
            }
        },
    },
    success: {
        type: DataTypes.BOOLEAN,
        defaultValue: true,
        comment: 'Whether the action was successful',
    },
    resource: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: 'Resource type affected: user, account, email, config, etc.',
    },
    resourceId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: 'ID of the affected resource',
    },
}, {
    indexes: [
        { fields: ['action'] },
        { fields: ['userId'] },
        { fields: ['createdAt'] },
        { fields: ['ipAddress'] },
    ],
});

// AnalyticsReport Model - 数据分析报告（支持分享和编辑）
const AnalyticsReport = sequelize.define('AnalyticsReport', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    dateRangeStart: {
        type: DataTypes.DATEONLY,
        allowNull: false,
    },
    dateRangeEnd: {
        type: DataTypes.DATEONLY,
        allowNull: false,
    },
    // 报告数据快照
    reportData: {
        type: DataTypes.JSONB,
        allowNull: true,
        comment: '报表数据快照（KPI、分类统计、趋势等）',
    },
    snapshotMeta: {
        type: DataTypes.JSONB,
        allowNull: true,
        comment: '报告快照元信息（生成时间、过滤条件、基线统计等）',
    },
    // AI生成的分析内容
    analysis: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'AI生成的原始分析内容',
    },
    // 人工编辑后的内容
    editedAnalysis: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: '人工编辑后的分析内容',
    },
    // 分享token（UUID格式）
    shareToken: {
        type: DataTypes.STRING(64),
        allowNull: true,
        // Note: unique constraint defined in indexes below
        comment: '分享链接token',
    },
    // 使用的AI模型
    model: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    // 创建者
    createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
}, {
    indexes: [
        { fields: ['accountId'] },
        { fields: ['shareToken'], unique: true },
        { fields: ['dateRangeStart', 'dateRangeEnd'] },
    ],
});

AnalyticsReport.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
AnalyticsReport.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });

// DisputeQueryLog Model - 争议退款 API 查询日志
const DisputeQueryLog = sequelize.define('DisputeQueryLog', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    senderEmail: {
        type: DataTypes.STRING,
        allowNull: false,
        comment: '发件人邮箱',
    },
    hasDispute: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        comment: '是否有争议记录',
    },
    orderCount: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: '争议订单数量',
    },
    totalAmount: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: '争议总金额',
    },
    apiResponse: {
        type: DataTypes.JSONB,
        allowNull: true,
        comment: 'API 原始响应',
    },
    error: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: '错误信息（如有）',
    },
    queriedAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
        comment: '查询时间',
    },
}, {
    indexes: [
        { fields: ['emailId'], name: 'dispute_query_log_email_id_idx' },
        { fields: ['senderEmail'], name: 'dispute_query_log_sender_email_idx' },
        { fields: ['hasDispute'], name: 'dispute_query_log_has_dispute_idx' },
        { fields: ['queriedAt'], name: 'dispute_query_log_queried_at_idx' },
    ],
});

DisputeQueryLog.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
Email.hasMany(DisputeQueryLog, { foreignKey: 'emailId', as: 'disputeQueryLogs' });

// ExternalApiKey Model - 外部 API 密钥管理
const ExternalApiKey = sequelize.define('ExternalApiKey', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    name: {
        type: DataTypes.STRING(100),
        allowNull: false,
        comment: '密钥名称（如：External integration key）',
    },
    keyHash: {
        type: DataTypes.STRING(64),
        allowNull: false,
        // Note: unique constraint defined in indexes below to avoid Sequelize ALTER syntax issues
        comment: 'API Key 的 SHA-256 哈希值',
    },
    keyPrefix: {
        type: DataTypes.STRING(12),
        allowNull: false,
        comment: '密钥前缀（仅用于展示识别）',
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
        comment: 'API Key 绑定的邮箱账户 ID',
    },
    isActive: {
        type: DataTypes.BOOLEAN,
        defaultValue: true,
        comment: '是否启用',
    },
    lastUsedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: '最后使用时间',
    },
    usageCount: {
        type: DataTypes.INTEGER,
        defaultValue: 0,
        comment: '调用次数',
    },
    createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
        comment: '创建者用户ID',
    },
}, {
    indexes: [
        { fields: ['keyHash'], unique: true, name: 'external_api_key_hash_unique_idx' },
        { fields: ['isActive'], name: 'external_api_key_active_idx' },
        { fields: ['accountId'], name: 'external_api_key_account_id_idx' },
    ],
});

ExternalApiKey.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
ExternalApiKey.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });

// ExternalApiLog Model - 外部 API 调用日志
const ExternalApiLog = sequelize.define('ExternalApiLog', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    apiKeyId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'ExternalApiKeys',
            key: 'id',
        },
        comment: '使用的 API Key ID（如果验证失败则为 null）',
    },
    endpoint: {
        type: DataTypes.STRING(100),
        allowNull: false,
        comment: '调用的端点',
    },
    queryEmail: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: '查询的邮箱地址',
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
        comment: '本次查询对应的邮箱账户 ID',
    },
    resultFound: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
        comment: '是否找到记录',
    },
    resultCount: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: '找到的记录数',
    },
    ipAddress: {
        type: DataTypes.STRING(50),
        allowNull: true,
        comment: '调用者 IP 地址',
    },
    success: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
        comment: '调用是否成功',
    },
    errorMessage: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: '错误信息',
    },
}, {
    indexes: [
        { fields: ['apiKeyId'], name: 'external_api_log_key_id_idx' },
        { fields: ['accountId'], name: 'external_api_log_account_id_idx' },
        { fields: ['createdAt'], name: 'external_api_log_created_at_idx' },
        { fields: ['queryEmail'], name: 'external_api_log_query_email_idx' },
    ],
});

ExternalApiLog.belongsTo(ExternalApiKey, { foreignKey: 'apiKeyId', as: 'apiKey' });
ExternalApiLog.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
ExternalApiKey.hasMany(ExternalApiLog, { foreignKey: 'apiKeyId', as: 'logs' });

// TokenUsageLog Model - AI 模型 Token 消耗日志
const TokenUsageLog = sequelize.define('TokenUsageLog', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    feature: {
        type: DataTypes.STRING(50),
        allowNull: false,
        comment: '功能场景：translation / spam_filter / analytics / chat / polish',
    },
    providerId: {
        type: DataTypes.STRING(100),
        allowNull: true,
        comment: '服务商 ID',
    },
    model: {
        type: DataTypes.STRING(100),
        allowNull: true,
        comment: '模型名',
    },
    promptTokens: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
        comment: 'prompt token 数',
    },
    completionTokens: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
        comment: 'completion token 数',
    },
    totalTokens: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
        comment: '总 token 数',
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: '关联邮件 ID（可选）',
    },
}, {
    indexes: [
        { fields: ['createdAt'], name: 'token_usage_log_created_at_idx' },
        { fields: ['feature'], name: 'token_usage_log_feature_idx' },
        { fields: ['model'], name: 'token_usage_log_model_idx' },
        { fields: ['feature', 'createdAt'], name: 'token_usage_log_feature_created_idx' },
    ],
});

// Database initialization
async function initDatabase() {
    try {
        try {
            await sequelize.sync({ alter: true });
            console.log('[Database] Models synchronized');
        } catch (syncError) {
            console.warn('[Database] Model sync warning (you can ignore this if schema is already updated):', syncError.message);
        }

        const bootstrapPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD;
        const bootstrapUsername = process.env.BOOTSTRAP_ADMIN_USERNAME || 'admin';
        const bootstrapDisplayName = process.env.BOOTSTRAP_ADMIN_DISPLAY_NAME || 'Administrator';

        if (bootstrapPassword) {
            const existingAdmin = await User.findOne({ where: { username: bootstrapUsername } });
            if (!existingAdmin) {
                const hashedPassword = await bcrypt.hash(bootstrapPassword, 10);
                await User.create({
                    username: bootstrapUsername,
                    password: hashedPassword,
                    displayName: bootstrapDisplayName,
                    role: 'superadmin',
                    department: null,
                });
                console.log(`[Database] Bootstrap admin created: ${bootstrapUsername}`);
            }
        }

        // 补齐默认问题类型（历史 DB 可能已存在部分类型；只新增缺失项，不覆盖用户自定义）
        const defaultCategories = [
            // 系统/兜底 - 不建议人工选择（但用于展示历史/未分类数据）
            { name: 'uncategorized', displayName: '未分类', color: '#95A5A6', sortOrder: 0, isActive: false },
            { name: 'duplicate', displayName: '（系统）重复邮件', color: '#95A5A6', sortOrder: 0, isActive: false },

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

        const existing = await EmailCategory.findAll({ attributes: ['name'], raw: true });
        const existingNames = new Set(existing.map(r => r.name));
        const missingCategories = defaultCategories.filter(c => !existingNames.has(c.name));

        if (missingCategories.length > 0) {
            await EmailCategory.bulkCreate(missingCategories);
            console.log(`[Database] Default email categories added: ${missingCategories.length}`);
        }
    } catch (error) {
        console.error('[Database] Sync error:', error);
    }
};

module.exports = {
    sequelize,
    User,
    MailAccount,
    Email,
    TranslationCache,
    TranslationJob,
    EmailCategory,
    EmailTicket,
    EmailTicketAssignment,
    AuditLog,
    AnalyticsReport,
    DisputeQueryLog,
    ExternalApiKey,
    ExternalApiLog,
    TokenUsageLog,
    initDatabase,
};
