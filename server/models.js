const { Sequelize, DataTypes } = require('sequelize');
require('dotenv').config();
const { encrypt, decrypt } = require('./utils/crypto');
const {
    buildAccountExternalCode,
    getLegacyExternalCodeByAccountId,
} = require('./utils/externalAccounts');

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
    },
    password: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    role: {
        type: DataTypes.ENUM('superadmin', 'admin', 'agent'),
        allowNull: false,
        defaultValue: 'agent',
        comment: '角色：superadmin=超级管理员, admin=管理员, agent=客服（兼容旧数据）',
    },
    department: {
        type: DataTypes.ENUM('operations', 'support', 'agent'),
        allowNull: true,
        defaultValue: 'agent',
        comment: '分组：operations=运营组, support=支持组, agent=客服组',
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
    employeeId: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: '外部身份编号',
    },
}, {
    indexes: [
        { fields: ['username'], unique: true, name: 'user_username_unique_idx' },
        { fields: ['employeeId'], unique: true, name: 'user_employee_id_unique_idx' },
    ],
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
    externalCode: {
        type: DataTypes.STRING(32),
        allowNull: true,
        comment: '外部 API 业务线代码（如 SUPPORT / SALES / PRODUCT）',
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
}, {
    indexes: [
        { fields: ['email'], unique: true, name: 'mail_account_email_unique_idx' },
        { fields: ['externalCode'], unique: true, name: 'mail_account_external_code_unique_idx' },
    ],
});

// Email Model
const Email = sequelize.define('Email', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    messageId: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    rfcInReplyTo: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'RFC In-Reply-To header，用于邮件会话串联',
    },
    rfcReferences: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'RFC References header，用于邮件会话串联',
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
        type: DataTypes.TEXT,
        allowNull: false,
    },
    fromName: {
        type: DataTypes.TEXT,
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
    recipientInfoIncomplete: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: '发件箱副本是否缺少完整收件人信息',
    },
    recipientInfoReason: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: '收件人信息不完整原因标记',
    },
    subject: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    body: {
        type: DataTypes.TEXT,
    },
    htmlBody: {
        type: DataTypes.TEXT,
    },
    preview: {
        type: DataTypes.TEXT,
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
    // 外部争议记录信息
    disputeInfo: {
        type: DataTypes.JSONB,
        allowNull: true,
        comment: '争议退款信息 { hasDispute, totalAmount, orderCount, latestDisputeAt, orders, checkedAt }'
    },
}, {
    indexes: [
        { fields: ['accountId'], name: 'email_account_id_idx' },
        { fields: ['messageId'], unique: true, name: 'email_message_id_unique_idx' },
        { fields: ['rfcInReplyTo'], name: 'email_rfc_in_reply_to_idx' },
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

const EmailImapUidClaim = sequelize.define('EmailImapUidClaim', {
    id: {
        type: DataTypes.BIGINT,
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
    folder: {
        type: DataTypes.STRING(255),
        allowNull: false,
    },
    mailboxFingerprint: {
        type: DataTypes.STRING(128),
        allowNull: true,
    },
    uidValidity: {
        type: DataTypes.BIGINT,
        allowNull: true,
    },
    uidValidityKnown: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    imapUid: {
        type: DataTypes.BIGINT,
        allowNull: false,
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
}, {
    indexes: [
        {
            fields: ['accountId', 'folder', 'mailboxFingerprint', 'uidValidity', 'imapUid'],
            unique: true,
            name: 'email_imap_uid_claim_known_unique_idx',
            where: { uidValidityKnown: true },
        },
        {
            fields: ['accountId', 'folder', 'imapUid'],
            unique: true,
            name: 'email_imap_uid_claim_unknown_unique_idx',
            where: { uidValidityKnown: false },
        },
        { fields: ['emailId'], name: 'email_imap_uid_claim_email_id_idx' },
        { fields: ['accountId', 'folder'], name: 'email_imap_uid_claim_account_folder_idx' },
    ],
});

// SenderNote Model - account + normalized customer email shared support note
const SenderNote = sequelize.define('SenderNote', {
    id: {
        type: DataTypes.BIGINT,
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
    senderEmail: {
        type: DataTypes.STRING(320),
        allowNull: false,
    },
    normalizedSenderEmail: {
        type: DataTypes.STRING(320),
        allowNull: false,
    },
    note: {
        type: DataTypes.TEXT,
        allowNull: false,
        defaultValue: '',
    },
    source: {
        type: DataTypes.STRING(50),
        allowNull: false,
        defaultValue: 'manual',
    },
    sourceEmailId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    updatedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['accountId', 'normalizedSenderEmail'], unique: true, name: 'sender_note_account_normalized_sender_unique_idx' },
        { fields: ['accountId', 'updatedAt'], name: 'sender_note_account_updated_idx' },
        { fields: ['sourceEmailId'], name: 'sender_note_source_email_id_idx' },
    ],
});

// DraftReply Model - AI 回复草稿与人工审批
const DraftReply = sequelize.define('DraftReply', {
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
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    subject: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    body: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    zhReview: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    status: {
        type: DataTypes.ENUM('pending', 'approved', 'edited_approved', 'rejected', 'sent', 'error'),
        allowNull: false,
        defaultValue: 'pending',
    },
    triggerType: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'manual',
        comment: 'manual / auto',
    },
    providerId: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    model: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    knowledgeVersion: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    knowledgeSnapshotHash: {
        type: DataTypes.STRING(64),
        allowNull: true,
    },
    aiResponseRaw: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    error: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    reviewedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    reviewedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    sentAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    smtpMessageId: {
        type: DataTypes.STRING,
        allowNull: true,
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
}, {
    indexes: [
        { fields: ['emailId'], name: 'draft_reply_email_id_idx' },
        { fields: ['accountId'], name: 'draft_reply_account_id_idx' },
        { fields: ['status'], name: 'draft_reply_status_idx' },
        { fields: ['createdAt'], name: 'draft_reply_created_at_idx' },
    ],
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

// ThreadSummaryCache Model - 往来记录摘要持久缓存（跨重启/部署）
const ThreadSummaryCache = sequelize.define('ThreadSummaryCache', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    cacheKey: {
        type: DataTypes.STRING(255),
        allowNull: false,
    },
    seedEmailId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    threadHash: {
        type: DataTypes.STRING(64),
        allowNull: false,
    },
    summaryVersion: {
        type: DataTypes.STRING(32),
        allowNull: false,
    },
    providerId: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    model: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    summaryJson: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    expiresAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
}, {
    indexes: [
        { fields: ['cacheKey'], unique: true, name: 'thread_summary_cache_key_unique_idx' },
        { fields: ['seedEmailId'], name: 'thread_summary_seed_email_id_idx' },
        { fields: ['threadHash'], name: 'thread_summary_thread_hash_idx' },
        { fields: ['expiresAt'], name: 'thread_summary_expires_at_idx' },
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
EmailImapUidClaim.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
EmailImapUidClaim.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
Email.hasMany(EmailImapUidClaim, { foreignKey: 'emailId', as: 'imapUidClaims' });
MailAccount.hasMany(EmailImapUidClaim, { foreignKey: 'accountId', as: 'imapUidClaims' });
DraftReply.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
DraftReply.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
DraftReply.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer' });
Email.hasMany(DraftReply, { foreignKey: 'emailId', as: 'draftReplies' });

SenderNote.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
SenderNote.belongsTo(Email, { foreignKey: 'sourceEmailId', as: 'sourceEmail' });
SenderNote.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
SenderNote.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
MailAccount.hasMany(SenderNote, { foreignKey: 'accountId', as: 'senderNotes' });
Email.hasMany(SenderNote, { foreignKey: 'sourceEmailId', as: 'senderNotes' });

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
}, {
    indexes: [
        { fields: ['name'], unique: true, name: 'email_category_name_unique_idx' },
    ],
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

const EmailProcessingEvent = sequelize.define('EmailProcessingEvent', {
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
        onDelete: 'CASCADE',
    },
    ticketId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'EmailTickets',
            key: 'id',
        },
        onDelete: 'CASCADE',
    },
    actorUserId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    eventType: {
        type: DataTypes.STRING(50),
        allowNull: false,
    },
    eventAt: {
        type: DataTypes.DATE,
        allowNull: false,
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
}, {
    indexes: [
        { fields: ['emailId', 'eventAt'], name: 'email_processing_events_email_event_at_idx' },
        { fields: ['ticketId', 'eventAt'], name: 'email_processing_events_ticket_event_at_idx' },
        { fields: ['actorUserId', 'eventAt'], name: 'email_processing_events_actor_event_at_idx' },
        { fields: ['eventType', 'eventAt'], name: 'email_processing_events_type_event_at_idx' },
    ],
});

// Define relationships
EmailTicket.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
EmailTicket.belongsTo(User, { foreignKey: 'assignedTo', as: 'assignee' });
Email.hasMany(EmailTicket, { foreignKey: 'emailId', as: 'tickets' });

EmailTicketAssignment.belongsTo(EmailTicket, { foreignKey: 'ticketId', as: 'ticket' });
EmailTicketAssignment.belongsTo(User, { foreignKey: 'assigneeId', as: 'assignee' });
EmailTicketAssignment.belongsTo(User, { foreignKey: 'assignedByUserId', as: 'assignedBy' });

EmailTicket.hasMany(EmailTicketAssignment, { foreignKey: 'ticketId', as: 'assignments' });

EmailProcessingEvent.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
EmailProcessingEvent.belongsTo(EmailTicket, { foreignKey: 'ticketId', as: 'ticket' });
EmailProcessingEvent.belongsTo(User, { foreignKey: 'actorUserId', as: 'actor' });

Email.hasMany(EmailProcessingEvent, { foreignKey: 'emailId', as: 'processingEvents' });
EmailTicket.hasMany(EmailProcessingEvent, { foreignKey: 'ticketId', as: 'processingEvents' });
User.hasMany(EmailProcessingEvent, { foreignKey: 'actorUserId', as: 'processingEvents' });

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
        { fields: ['shareToken'], unique: true, name: 'analytics_report_share_token_unique_idx' },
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
        comment: '密钥名称（如：合作方名称）',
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
        comment: '密钥前缀，用于展示识别',
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
        comment: 'API Key 绑定的业务线账号 ID',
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
        comment: '本次查询对应的业务线账号 ID',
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

const QualityReviewBatch = sequelize.define('QualityReviewBatch', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    source: {
        type: DataTypes.STRING(50),
        allowNull: false,
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    filters: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    candidateCount: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    createdCount: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    updatedCount: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    skippedDuplicateCount: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    cooldownSkippedCount: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    outcomeSummary: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    status: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'completed',
    },
    error: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
}, {
    indexes: [
        { fields: ['accountId', 'source', 'createdAt'], name: 'quality_review_batch_account_source_idx' },
        { fields: ['createdBy', 'createdAt'], name: 'quality_review_batch_created_by_idx' },
    ],
});

const QualityReviewCase = sequelize.define('QualityReviewCase', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    source: {
        type: DataTypes.STRING(50),
        allowNull: false,
    },
    batchId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'QualityReviewBatches',
            key: 'id',
        },
    },
    externalApiLogId: {
        type: DataTypes.INTEGER,
        allowNull: true,
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    targetType: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'email',
    },
    targetEmailId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    targetTicketId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'EmailTickets',
            key: 'id',
        },
    },
    queryEmail: {
        type: DataTypes.STRING(320),
        allowNull: true,
    },
    contextEmailIds: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    contextEmailCount: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    latestMatchedEmailAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    firstMatchedEmailAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    status: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'pending',
    },
    priority: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'normal',
    },
    reviewedHandlerId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    reviewedHandlerDepartmentSnapshot: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'unknown',
    },
    assignedReviewerId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    assignedReviewerAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    category: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    reviewResult: {
        type: DataTypes.STRING(50),
        allowNull: true,
    },
    legacyReviewResult: {
        type: DataTypes.STRING(50),
        allowNull: true,
    },
    reviewNotes: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    reviewedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    reviewedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    lastMatchedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    sourceMetadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    autoClaimedOnComplete: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
}, {
    indexes: [
        { fields: ['accountId', 'queryEmail', 'status'], name: 'quality_review_case_account_query_status_idx' },
        { fields: ['accountId', 'targetEmailId', 'targetTicketId', 'status'], name: 'quality_review_case_target_status_idx' },
        { fields: ['status', 'updatedAt'], name: 'quality_review_case_status_updated_idx' },
        { fields: ['source', 'status'], name: 'quality_review_case_source_status_idx' },
        { fields: ['category', 'status'], name: 'quality_review_case_category_status_idx' },
        { fields: ['reviewedHandlerId', 'status'], name: 'quality_review_case_handler_status_idx' },
        { fields: ['assignedReviewerId', 'status', 'updatedAt'], name: 'quality_review_case_assigned_reviewer_status_idx' },
        { fields: ['accountId', 'reviewedHandlerDepartmentSnapshot', 'createdAt'], name: 'quality_review_case_handler_department_created_idx' },
        { fields: ['accountId', 'assignedReviewerId', 'assignedReviewerAt'], name: 'quality_review_case_assigned_at_idx' },
        { fields: ['accountId', 'reviewResult', 'reviewedAt'], name: 'quality_review_case_result_reviewed_at_idx' },
        { fields: ['accountId', 'reviewedHandlerId', 'reviewedAt'], name: 'quality_review_case_handler_reviewed_at_idx' },
        { fields: ['accountId', 'status', 'createdAt'], name: 'quality_review_case_status_created_idx' },
        { fields: ['accountId', 'assignedReviewerId', 'reviewedAt'], name: 'quality_review_case_reviewer_reviewed_at_idx' },
        { fields: ['batchId'], name: 'quality_review_case_batch_idx' },
        { fields: ['externalApiLogId'], name: 'quality_review_case_external_log_idx' },
    ],
});

QualityReviewBatch.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
QualityReviewBatch.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
QualityReviewBatch.hasMany(QualityReviewCase, { foreignKey: 'batchId', as: 'cases' });

QualityReviewCase.belongsTo(QualityReviewBatch, { foreignKey: 'batchId', as: 'batch' });
QualityReviewCase.belongsTo(ExternalApiLog, { foreignKey: 'externalApiLogId', as: 'externalApiLog', constraints: false });
QualityReviewCase.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
QualityReviewCase.belongsTo(Email, { foreignKey: 'targetEmailId', as: 'targetEmail' });
QualityReviewCase.belongsTo(EmailTicket, { foreignKey: 'targetTicketId', as: 'targetTicket' });
QualityReviewCase.belongsTo(User, { foreignKey: 'reviewedHandlerId', as: 'reviewedHandler' });
QualityReviewCase.belongsTo(User, { foreignKey: 'assignedReviewerId', as: 'assignedReviewer' });
QualityReviewCase.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer' });
Email.hasMany(QualityReviewCase, { foreignKey: 'targetEmailId', as: 'qualityReviewCases' });

async function ensureMailAccountExternalCodes() {
    const accounts = await MailAccount.findAll({
        order: [['id', 'ASC']],
    });

    for (const account of accounts) {
        if (account.externalCode) {
            const legacyCode = getLegacyExternalCodeByAccountId(account.id);
            if (legacyCode && account.externalCode !== legacyCode) {
                await account.update({ externalCode: legacyCode });
            }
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

// KnowledgeArticle Model - 已发布知识库文章元数据
const KnowledgeArticle = sequelize.define('KnowledgeArticle', {
    id: {
        type: DataTypes.STRING(120),
        primaryKey: true,
    },
    title: {
        type: DataTypes.STRING(255),
        allowNull: false,
    },
    product: {
        type: DataTypes.STRING(80),
        allowNull: false,
    },
    category: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'draft',
    },
    riskLevel: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'medium',
    },
    autoReplyAllowed: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    keywords: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    requiredEvidence: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    forbiddenClaims: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    owner: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    reviewedBy: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    reviewedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    expiresAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    sourcePath: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    sourceCommit: {
        type: DataTypes.STRING(80),
        allowNull: true,
    },
    contentHash: {
        type: DataTypes.STRING(64),
        allowNull: false,
    },
    knowledgeVersion: {
        type: DataTypes.STRING(100),
        allowNull: false,
    },
    content: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    contentZh: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    replyTemplateEn: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    replyTemplates: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['product'], name: 'knowledge_article_product_idx' },
        { fields: ['status'], name: 'knowledge_article_status_idx' },
        { fields: ['autoReplyAllowed'], name: 'knowledge_article_auto_reply_allowed_idx' },
        { fields: ['knowledgeVersion'], name: 'knowledge_article_version_idx' },
        { fields: ['contentHash'], name: 'knowledge_article_content_hash_idx' },
    ],
});

// KnowledgeChunk Model - 知识库检索分块；pgvector 列由显式迁移脚本创建和维护
const KnowledgeChunk = sequelize.define('KnowledgeChunk', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    articleId: {
        type: DataTypes.STRING(120),
        allowNull: false,
        references: {
            model: 'KnowledgeArticles',
            key: 'id',
        },
    },
    chunkIndex: {
        type: DataTypes.INTEGER,
        allowNull: false,
    },
    heading: {
        type: DataTypes.STRING(255),
        allowNull: true,
    },
    content: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    contentZh: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    contentOriginal: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    tokenCount: {
        type: DataTypes.INTEGER,
        allowNull: true,
    },
    embeddingModel: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    embeddingDim: {
        type: DataTypes.INTEGER,
        allowNull: true,
    },
    embeddingHash: {
        type: DataTypes.STRING(64),
        allowNull: true,
    },
    contentHash: {
        type: DataTypes.STRING(64),
        allowNull: false,
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['articleId'], name: 'knowledge_chunk_article_id_idx' },
        { fields: ['contentHash'], name: 'knowledge_chunk_content_hash_idx' },
        { fields: ['embeddingModel'], name: 'knowledge_chunk_embedding_model_idx' },
    ],
});

// AutoReplyPolicy Model - 账号级自动回复策略
const AutoReplyPolicy = sequelize.define('AutoReplyPolicy', {
    id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
    },
    name: {
        type: DataTypes.STRING(200),
        allowNull: false,
        defaultValue: '账号自动回复策略',
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    product: {
        type: DataTypes.STRING(80),
        allowNull: true,
    },
    enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    autoSendEnabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    allowAttachmentEmails: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    hourlyLimit: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
    },
    dailyLimit: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 20,
    },
    minConfidence: {
        type: DataTypes.FLOAT,
        allowNull: false,
        defaultValue: 0.9,
    },
    settings: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    updatedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
}, {
    indexes: [
        { fields: ['accountId'], unique: true, name: 'auto_reply_policy_account_unique_idx' },
        { fields: ['enabled'], name: 'auto_reply_policy_enabled_idx' },
    ],
});

// AutoReplyJob Model - 持久化自动回复队列
const AutoReplyJob = sequelize.define('AutoReplyJob', {
    id: {
        type: DataTypes.BIGINT,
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
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'queued',
    },
    triggerType: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'manual',
    },
    attempts: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    maxAttempts: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 3,
    },
    priority: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 100,
    },
    nextRunAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    lockedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    lockedBy: {
        type: DataTypes.STRING(100),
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
    lastError: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['emailId'], unique: true, name: 'auto_reply_job_email_unique_idx' },
        { fields: ['status', 'nextRunAt'], name: 'auto_reply_job_status_next_run_idx' },
        { fields: ['accountId', 'status'], name: 'auto_reply_job_account_status_idx' },
        { fields: ['lockedAt'], name: 'auto_reply_job_locked_at_idx' },
    ],
});

// AutoReplyRun Model - 单次自动回复决策审计
const AutoReplyRun = sequelize.define('AutoReplyRun', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    jobId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutoReplyJobs',
            key: 'id',
        },
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'created',
    },
    decision: {
        type: DataTypes.STRING(40),
        allowNull: false,
        defaultValue: 'manual_required',
    },
    riskLevel: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'unknown',
    },
    confidence: {
        type: DataTypes.FLOAT,
        allowNull: true,
    },
    language: {
        type: DataTypes.STRING(40),
        allowNull: true,
    },
    knowledgeVersion: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    knowledgeRefs: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    riskReasons: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    replyPlan: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    evidence: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    verificationResult: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    attachmentsUsed: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    generatedSubject: {
        type: DataTypes.STRING(500),
        allowNull: true,
    },
    generatedBody: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    zhReview: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    sentEmailId: {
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
    error: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['emailId'], name: 'auto_reply_run_email_id_idx' },
        { fields: ['jobId'], name: 'auto_reply_run_job_id_idx' },
        { fields: ['accountId', 'createdAt'], name: 'auto_reply_run_account_created_idx' },
        { fields: ['decision'], name: 'auto_reply_run_decision_idx' },
        { fields: ['status'], name: 'auto_reply_run_status_idx' },
    ],
});

// AutoReplyDecisionLog Model - 自动回复决策步骤日志
const AutoReplyDecisionLog = sequelize.define('AutoReplyDecisionLog', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    runId: {
        type: DataTypes.BIGINT,
        allowNull: false,
        references: {
            model: 'AutoReplyRuns',
            key: 'id',
        },
    },
    step: {
        type: DataTypes.STRING(80),
        allowNull: false,
    },
    level: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'info',
    },
    message: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    data: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
}, {
    indexes: [
        { fields: ['runId', 'createdAt'], name: 'auto_reply_decision_log_run_created_idx' },
        { fields: ['step'], name: 'auto_reply_decision_log_step_idx' },
    ],
});

const ReplyFaq = sequelize.define('ReplyFaq', {
    id: {
        type: DataTypes.BIGINT,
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
    category: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    title: {
        type: DataTypes.STRING(200),
        allowNull: false,
    },
    body: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    bodyZh: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    keywords: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    sortOrder: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
    },
    enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
    },
    createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    updatedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['accountId', 'enabled', 'sortOrder'], name: 'reply_faq_account_enabled_sort_idx' },
        { fields: ['accountId', 'category'], name: 'reply_faq_account_category_idx' },
        { fields: ['accountId', 'updatedAt'], name: 'reply_faq_account_updated_idx' },
    ],
});

const ReplyFaqRevision = sequelize.define('ReplyFaqRevision', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    faqId: {
        type: DataTypes.BIGINT,
        allowNull: false,
        references: {
            model: 'ReplyFaqs',
            key: 'id',
        },
    },
    revision: {
        type: DataTypes.INTEGER,
        allowNull: false,
    },
    snapshot: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    changeType: {
        type: DataTypes.STRING(30),
        allowNull: false,
    },
    changeSummary: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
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
        { fields: ['faqId', 'revision'], unique: true, name: 'reply_faq_revision_unique_idx' },
        { fields: ['faqId', 'createdAt'], name: 'reply_faq_revision_created_idx' },
    ],
});

const ReplyTemplate = sequelize.define('ReplyTemplate', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    key: {
        type: DataTypes.STRING(120),
        allowNull: false,
    },
    name: {
        type: DataTypes.STRING(200),
        allowNull: false,
    },
    product: {
        type: DataTypes.STRING(80),
        allowNull: true,
    },
    scenario: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    riskLevel: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'medium',
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'draft',
    },
    currentVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        comment: '指向当前发布版本；不加硬外键以避免模板与版本表循环依赖',
    },
    createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['key'], name: 'reply_template_key_idx' },
        { fields: ['accountId', 'key'], name: 'reply_template_account_key_idx' },
        { fields: ['status'], name: 'reply_template_status_idx' },
        { fields: ['product', 'scenario'], name: 'reply_template_product_scenario_idx' },
    ],
});

const ReplyTemplateVersion = sequelize.define('ReplyTemplateVersion', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    templateId: {
        type: DataTypes.BIGINT,
        allowNull: false,
        references: {
            model: 'ReplyTemplates',
            key: 'id',
        },
    },
    version: {
        type: DataTypes.INTEGER,
        allowNull: false,
    },
    language: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'en',
    },
    subject: {
        type: DataTypes.STRING(500),
        allowNull: true,
    },
    body: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    bodyZh: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    variables: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'draft',
    },
    approvedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    publishedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    approvedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    publishedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    rollbackFromVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'ReplyTemplateVersions',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['templateId', 'version'], unique: true, name: 'reply_template_version_unique_idx' },
        { fields: ['templateId', 'status'], name: 'reply_template_version_template_status_idx' },
        { fields: ['status'], name: 'reply_template_version_status_idx' },
    ],
});

const AutomationRule = sequelize.define('AutomationRule', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    key: {
        type: DataTypes.STRING(120),
        allowNull: false,
    },
    name: {
        type: DataTypes.STRING(200),
        allowNull: false,
    },
    product: {
        type: DataTypes.STRING(80),
        allowNull: true,
    },
    scenario: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    riskLevel: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'medium',
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'draft',
    },
    currentVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        comment: '指向当前发布版本；不加硬外键以避免规则与版本表循环依赖',
    },
    createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['key'], name: 'automation_rule_key_idx' },
        { fields: ['accountId', 'key'], name: 'automation_rule_account_key_idx' },
        { fields: ['status'], name: 'automation_rule_status_idx' },
        { fields: ['product', 'scenario'], name: 'automation_rule_product_scenario_idx' },
    ],
});

const AutomationRuleVersion = sequelize.define('AutomationRuleVersion', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    ruleId: {
        type: DataTypes.BIGINT,
        allowNull: false,
        references: {
            model: 'AutomationRules',
            key: 'id',
        },
    },
    version: {
        type: DataTypes.INTEGER,
        allowNull: false,
    },
    categoryCondition: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    handlingStatusCondition: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    conditions: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    actions: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    priority: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 100,
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'draft',
    },
    approvedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    publishedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    approvedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    publishedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    rollbackFromVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutomationRuleVersions',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['ruleId', 'version'], unique: true, name: 'automation_rule_version_unique_idx' },
        { fields: ['ruleId', 'status'], name: 'automation_rule_version_rule_status_idx' },
        { fields: ['status'], name: 'automation_rule_version_status_idx' },
        { fields: ['priority'], name: 'automation_rule_version_priority_idx' },
    ],
});

const AutoReplyKnowledgeVersion = sequelize.define('AutoReplyKnowledgeVersion', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    version: {
        type: DataTypes.STRING(80),
        allowNull: false,
    },
    product: {
        type: DataTypes.STRING(80),
        allowNull: true,
    },
    sourceType: {
        type: DataTypes.STRING(40),
        allowNull: false,
        defaultValue: 'manual',
    },
    title: {
        type: DataTypes.STRING(255),
        allowNull: false,
    },
    content: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    contentZh: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    categoryCondition: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    scenario: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    riskLevel: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'medium',
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'draft',
    },
    effectiveFrom: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    expiresAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    approvedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    publishedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    approvedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    publishedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    rollbackFromVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutoReplyKnowledgeVersions',
            key: 'id',
        },
    },
    sourceRefs: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['version'], name: 'auto_reply_knowledge_version_version_idx' },
        { fields: ['product', 'scenario'], name: 'auto_reply_knowledge_version_product_scenario_idx' },
        { fields: ['status'], name: 'auto_reply_knowledge_version_status_idx' },
        { fields: ['riskLevel'], name: 'auto_reply_knowledge_version_risk_idx' },
        { fields: ['expiresAt'], name: 'auto_reply_knowledge_version_expires_idx' },
    ],
});

const AutoReplyApprovalTask = sequelize.define('AutoReplyApprovalTask', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    emailId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Emails',
            key: 'id',
        },
    },
    draftReplyId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'DraftReplies',
            key: 'id',
        },
    },
    accountId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'MailAccounts',
            key: 'id',
        },
    },
    taskType: {
        type: DataTypes.STRING(50),
        allowNull: false,
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'pending',
    },
    priority: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 100,
    },
    assignedTo: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    resolvedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    resolvedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    decisionPayload: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
    ruleVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutomationRuleVersions',
            key: 'id',
        },
    },
    templateVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'ReplyTemplateVersions',
            key: 'id',
        },
    },
    knowledgeVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutoReplyKnowledgeVersions',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['emailId'], name: 'auto_reply_approval_task_email_id_idx' },
        { fields: ['draftReplyId'], name: 'auto_reply_approval_task_draft_reply_id_idx' },
        { fields: ['accountId', 'status'], name: 'auto_reply_approval_task_account_status_idx' },
        { fields: ['taskType', 'status'], name: 'auto_reply_approval_task_type_status_idx' },
        { fields: ['assignedTo', 'status'], name: 'auto_reply_approval_task_assigned_status_idx' },
    ],
});

const AutoReplyKnowledgeCandidate = sequelize.define('AutoReplyKnowledgeCandidate', {
    id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
    },
    sourceType: {
        type: DataTypes.STRING(40),
        allowNull: false,
    },
    sourceEmailIds: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    candidateType: {
        type: DataTypes.STRING(30),
        allowNull: false,
    },
    product: {
        type: DataTypes.STRING(80),
        allowNull: true,
    },
    categorySuggestion: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    handlingStatusSuggestion: {
        type: DataTypes.STRING(40),
        allowNull: true,
    },
    scenario: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    riskLevel: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'medium',
    },
    content: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    contentZh: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'candidate',
    },
    reviewedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    publishedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    reviewedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    publishedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    publishedRef: {
        type: DataTypes.JSONB,
        allowNull: true,
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['candidateType', 'status'], name: 'auto_reply_knowledge_candidate_type_status_idx' },
        { fields: ['product', 'scenario'], name: 'auto_reply_knowledge_candidate_product_scenario_idx' },
        { fields: ['categorySuggestion'], name: 'auto_reply_knowledge_candidate_category_suggestion_idx' },
        { fields: ['status'], name: 'auto_reply_knowledge_candidate_status_idx' },
    ],
});

const AutoReplyClassification = sequelize.define('AutoReplyClassification', {
    id: {
        type: DataTypes.BIGINT,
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
    runId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutoReplyRuns',
            key: 'id',
        },
    },
    categorySuggestion: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    handlingStatusSuggestion: {
        type: DataTypes.STRING(40),
        allowNull: true,
    },
    scenario: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    riskLevel: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'unknown',
    },
    confidence: {
        type: DataTypes.FLOAT,
        allowNull: true,
    },
    status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'suggested',
    },
    model: {
        type: DataTypes.STRING(100),
        allowNull: true,
    },
    classifierVersion: {
        type: DataTypes.STRING(80),
        allowNull: true,
    },
    evidence: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['emailId', 'createdAt'], name: 'auto_reply_classification_email_created_idx' },
        { fields: ['runId'], name: 'auto_reply_classification_run_id_idx' },
        { fields: ['categorySuggestion'], name: 'auto_reply_classification_category_suggestion_idx' },
        { fields: ['handlingStatusSuggestion'], name: 'auto_reply_classification_handling_suggestion_idx' },
        { fields: ['status'], name: 'auto_reply_classification_status_idx' },
    ],
});

const AutoReplyFeedback = sequelize.define('AutoReplyFeedback', {
    id: {
        type: DataTypes.BIGINT,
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
    draftReplyId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'DraftReplies',
            key: 'id',
        },
    },
    runId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutoReplyRuns',
            key: 'id',
        },
    },
    actorId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Users',
            key: 'id',
        },
    },
    feedbackType: {
        type: DataTypes.STRING(30),
        allowNull: false,
    },
    originalBody: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    finalBody: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    editSummary: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
    templateVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'ReplyTemplateVersions',
            key: 'id',
        },
    },
    ruleVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutomationRuleVersions',
            key: 'id',
        },
    },
    knowledgeVersionId: {
        type: DataTypes.BIGINT,
        allowNull: true,
        references: {
            model: 'AutoReplyKnowledgeVersions',
            key: 'id',
        },
    },
    metadata: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: {},
    },
}, {
    indexes: [
        { fields: ['emailId'], name: 'auto_reply_feedback_email_id_idx' },
        { fields: ['draftReplyId'], name: 'auto_reply_feedback_draft_reply_id_idx' },
        { fields: ['runId'], name: 'auto_reply_feedback_run_id_idx' },
        { fields: ['feedbackType'], name: 'auto_reply_feedback_type_idx' },
    ],
});

KnowledgeArticle.hasMany(KnowledgeChunk, { foreignKey: 'articleId', as: 'chunks' });
KnowledgeChunk.belongsTo(KnowledgeArticle, { foreignKey: 'articleId', as: 'article' });

AutoReplyPolicy.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
AutoReplyPolicy.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
MailAccount.hasOne(AutoReplyPolicy, { foreignKey: 'accountId', as: 'autoReplyPolicy' });

AutoReplyJob.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
AutoReplyJob.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
Email.hasOne(AutoReplyJob, { foreignKey: 'emailId', as: 'autoReplyJob' });

AutoReplyRun.belongsTo(AutoReplyJob, { foreignKey: 'jobId', as: 'job' });
AutoReplyRun.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
AutoReplyRun.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
AutoReplyRun.belongsTo(Email, { foreignKey: 'sentEmailId', as: 'sentEmail' });
AutoReplyJob.hasMany(AutoReplyRun, { foreignKey: 'jobId', as: 'runs' });
Email.hasMany(AutoReplyRun, { foreignKey: 'emailId', as: 'autoReplyRuns' });

AutoReplyDecisionLog.belongsTo(AutoReplyRun, { foreignKey: 'runId', as: 'run' });
AutoReplyRun.hasMany(AutoReplyDecisionLog, { foreignKey: 'runId', as: 'decisionLogs' });

ReplyFaq.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
ReplyFaq.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
ReplyFaq.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
MailAccount.hasMany(ReplyFaq, { foreignKey: 'accountId', as: 'replyFaqs' });
ReplyFaq.hasMany(ReplyFaqRevision, { foreignKey: 'faqId', as: 'revisions' });
ReplyFaqRevision.belongsTo(ReplyFaq, { foreignKey: 'faqId', as: 'faq' });
ReplyFaqRevision.belongsTo(User, { foreignKey: 'createdBy', as: 'actor' });

ReplyTemplate.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
ReplyTemplate.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
ReplyTemplate.hasMany(ReplyTemplateVersion, { foreignKey: 'templateId', as: 'versions' });
ReplyTemplateVersion.belongsTo(ReplyTemplate, { foreignKey: 'templateId', as: 'template' });
ReplyTemplateVersion.belongsTo(User, { foreignKey: 'approvedBy', as: 'approver' });
ReplyTemplateVersion.belongsTo(User, { foreignKey: 'publishedBy', as: 'publisher' });

AutomationRule.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
AutomationRule.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
AutomationRule.hasMany(AutomationRuleVersion, { foreignKey: 'ruleId', as: 'versions' });
AutomationRuleVersion.belongsTo(AutomationRule, { foreignKey: 'ruleId', as: 'rule' });
AutomationRuleVersion.belongsTo(User, { foreignKey: 'approvedBy', as: 'approver' });
AutomationRuleVersion.belongsTo(User, { foreignKey: 'publishedBy', as: 'publisher' });

AutoReplyKnowledgeVersion.belongsTo(User, { foreignKey: 'approvedBy', as: 'approver' });
AutoReplyKnowledgeVersion.belongsTo(User, { foreignKey: 'publishedBy', as: 'publisher' });

AutoReplyApprovalTask.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
AutoReplyApprovalTask.belongsTo(DraftReply, { foreignKey: 'draftReplyId', as: 'draftReply' });
AutoReplyApprovalTask.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
AutoReplyApprovalTask.belongsTo(User, { foreignKey: 'assignedTo', as: 'assignee' });
AutoReplyApprovalTask.belongsTo(User, { foreignKey: 'resolvedBy', as: 'resolver' });
AutoReplyApprovalTask.belongsTo(AutomationRuleVersion, { foreignKey: 'ruleVersionId', as: 'ruleVersion' });
AutoReplyApprovalTask.belongsTo(ReplyTemplateVersion, { foreignKey: 'templateVersionId', as: 'templateVersion' });
AutoReplyApprovalTask.belongsTo(AutoReplyKnowledgeVersion, { foreignKey: 'knowledgeVersionId', as: 'knowledgeVersion' });
Email.hasMany(AutoReplyApprovalTask, { foreignKey: 'emailId', as: 'autoReplyApprovalTasks' });
DraftReply.hasMany(AutoReplyApprovalTask, { foreignKey: 'draftReplyId', as: 'autoReplyApprovalTasks' });

AutoReplyKnowledgeCandidate.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer' });
AutoReplyKnowledgeCandidate.belongsTo(User, { foreignKey: 'publishedBy', as: 'publisher' });

AutoReplyClassification.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
AutoReplyClassification.belongsTo(AutoReplyRun, { foreignKey: 'runId', as: 'run' });
Email.hasMany(AutoReplyClassification, { foreignKey: 'emailId', as: 'autoReplyClassifications' });
AutoReplyRun.hasMany(AutoReplyClassification, { foreignKey: 'runId', as: 'classifications' });

AutoReplyFeedback.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
AutoReplyFeedback.belongsTo(DraftReply, { foreignKey: 'draftReplyId', as: 'draftReply' });
AutoReplyFeedback.belongsTo(AutoReplyRun, { foreignKey: 'runId', as: 'run' });
AutoReplyFeedback.belongsTo(User, { foreignKey: 'actorId', as: 'actor' });
AutoReplyFeedback.belongsTo(ReplyTemplateVersion, { foreignKey: 'templateVersionId', as: 'templateVersion' });
AutoReplyFeedback.belongsTo(AutomationRuleVersion, { foreignKey: 'ruleVersionId', as: 'ruleVersion' });
AutoReplyFeedback.belongsTo(AutoReplyKnowledgeVersion, { foreignKey: 'knowledgeVersionId', as: 'knowledgeVersion' });
Email.hasMany(AutoReplyFeedback, { foreignKey: 'emailId', as: 'autoReplyFeedback' });
DraftReply.hasMany(AutoReplyFeedback, { foreignKey: 'draftReplyId', as: 'autoReplyFeedback' });

async function synchronizeDatabaseSchema() {
    if (isProduction) {
        if (process.env.DB_SCHEMA_SYNC && process.env.DB_SCHEMA_SYNC !== 'none') {
            console.warn('[Database] DB_SCHEMA_SYNC is ignored in production; automatic schema sync is disabled');
        }
        await sequelize.authenticate();
        console.log('[Database] Connection authenticated; automatic schema sync disabled in production');
        return;
    }

    const syncMode = process.env.DB_SCHEMA_SYNC || 'alter';
    if (syncMode === 'none') {
        await sequelize.authenticate();
        console.log('[Database] Connection authenticated; schema sync disabled by DB_SCHEMA_SYNC=none');
        return;
    }

    if (syncMode !== 'alter') {
        throw new Error(`Unsupported DB_SCHEMA_SYNC mode: ${syncMode}`);
    }

    await sequelize.sync({ alter: true });
    console.log('[Database] Models synchronized');
}

// Database initialization
async function initDatabase() {
    try {
        await synchronizeDatabaseSchema();
        await ensureMailAccountExternalCodes();
        console.log('[Database] Mail account external codes synchronized');

        // NOTE: Default admin user creation removed for security.
        // Users should be created manually via the user management UI.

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
        console.error('[Database] Initialization error:', error);
        throw error;
    }
};

module.exports = {
    sequelize,
    User,
    MailAccount,
    Email,
    EmailImapUidClaim,
    SenderNote,
    DraftReply,
    TranslationCache,
    ThreadSummaryCache,
    TranslationJob,
    EmailCategory,
    EmailTicket,
    EmailTicketAssignment,
    EmailProcessingEvent,
    AuditLog,
    AnalyticsReport,
    DisputeQueryLog,
    ExternalApiKey,
    ExternalApiLog,
    QualityReviewBatch,
    QualityReviewCase,
    TokenUsageLog,
    KnowledgeArticle,
    KnowledgeChunk,
    AutoReplyPolicy,
    AutoReplyJob,
    AutoReplyRun,
    AutoReplyDecisionLog,
    ReplyFaq,
    ReplyFaqRevision,
    ReplyTemplate,
    ReplyTemplateVersion,
    AutomationRule,
    AutomationRuleVersion,
    AutoReplyKnowledgeVersion,
    AutoReplyApprovalTask,
    AutoReplyKnowledgeCandidate,
    AutoReplyClassification,
    AutoReplyFeedback,
    ensureMailAccountExternalCodes,
    initDatabase,
    synchronizeDatabaseSchema,
};
