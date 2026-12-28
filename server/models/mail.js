'use strict';

const { Op } = require('sequelize');

module.exports = function defineMailModels({ sequelize, DataTypes, encrypt, decrypt }) {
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
            allowNull: true,
        },
        imapPort: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 993,
        },
        smtpHost: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        smtpPort: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 465,
        },
        username: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        externalCode: {
            type: DataTypes.STRING(32),
            allowNull: true,
            comment: '外部 API 业务线代码（如 SUPPORT / SALES）',
        },
        aiReplySignatureName: {
            type: DataTypes.STRING(120),
            allowNull: true,
            comment: 'AI 智能润色使用的完整落款；空值沿用邮箱域名自动生成',
        },
        password: {
            type: DataTypes.STRING,
            allowNull: true,
            // Password is encrypted at rest using AES-256-GCM
            get() {
                const encryptedValue = this.getDataValue('password');
                if (encryptedValue === null || encryptedValue === undefined) return null;
                return decrypt(encryptedValue); // Returns plaintext for use, handles unencrypted for backwards compat
            },
            set(value) {
                if (value === null || value === undefined) {
                    this.setDataValue('password', null);
                    return;
                }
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
                if (value === null || value === undefined) {
                    this.setDataValue('folders', null);
                    return;
                }
                this.setDataValue('folders', JSON.stringify(value));
            },
        },
        removedAt: {
            type: DataTypes.DATE,
            allowNull: true,
            comment: '解除邮箱接入的时间；非空时仅保留历史身份',
        },
        removedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Users',
                key: 'id',
            },
        },
    }, {
        indexes: [
            { fields: ['email'], unique: true, name: 'mail_account_email_unique_idx' },
            { fields: ['externalCode'], unique: true, name: 'mail_account_external_code_unique_idx' },
            { fields: ['isActive', 'id'], where: { removedAt: null }, name: 'mail_account_operational_active_idx' },
        ],
    });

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
            comment: 'AI分析结果 {isLegitimate, confidence, reason, analyzedAt, restoreReview?}'
        },
        spamFailureCount: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 0,
            comment: '连续分析失败次数；分析成功时清零'
        },
        spamRetryAfter: {
            type: DataTypes.DATE,
            allowNull: true,
            comment: '连续失败达阈值后的重试时间下限'
        },
        // 争议退款用户信息（可选外部争议查询 API）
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
            { fields: ['replyTo'], name: 'email_reply_to_idx' },
            { name: 'email_rfc_references_trgm_idx', using: 'gin', fields: [{ name: 'rfcReferences', operator: 'gin_trgm_ops' }] },
            { fields: ['receivedAt'], name: 'email_received_at_idx' },
            { fields: ['status'], name: 'email_status_idx' },
            { fields: ['isRead'], name: 'email_is_read_idx' },
            { fields: ['assignedTo'], name: 'email_assigned_to_idx' },
            { fields: ['folder'], name: 'email_folder_idx' },
            // Composite indexes for common queries
            { fields: ['accountId', 'folder'], name: 'email_account_folder_idx' },
            { fields: ['status', 'assignedTo'], name: 'email_status_assigned_idx' },
            {
                name: 'email_account_lower_from_received_idx',
                fields: ['accountId', sequelize.literal('lower("from")'), { name: 'receivedAt', order: 'DESC' }],
                where: { direction: 'incoming' },
            },
            {
                name: 'email_account_norm_from_received_idx',
                fields: [
                    'accountId',
                    sequelize.literal(`lower(btrim(regexp_replace("from", '^.*<([^>]+)>.*$', '\\1')))`),
                    { name: 'receivedAt', order: 'DESC' },
                ],
                where: { direction: 'incoming' },
            },
            {
                name: 'email_account_folder_received_idx',
                fields: ['accountId', 'folder', { name: 'receivedAt', order: 'DESC' }],
            },
            {
                name: 'email_assigned_replied_received_idx',
                fields: ['assignedTo', 'isReplied', { name: 'receivedAt', order: 'DESC' }],
            },
            {
                name: 'email_account_spam_pending_idx',
                fields: ['accountId', { name: 'receivedAt', order: 'DESC' }],
                where: sequelize.literal('"spamAnalyzed" IS DISTINCT FROM true'),
            },
            {
                name: 'email_outgoing_replied_subject_idx',
                fields: ['accountId', 'subject'],
                where: { direction: 'outgoing', isReplied: true },
            },
            {
                name: 'email_empty_body_backfill_idx',
                fields: ['accountId', { name: 'receivedAt', order: 'DESC' }],
                where: sequelize.literal(`("body" IS NULL OR "body" = '') AND ("htmlBody" IS NULL OR "htmlBody" = '')`),
            },
        ]
    });

    const OutboundSendAttempt = sequelize.define('OutboundSendAttempt', {
        id: {
            type: DataTypes.UUID,
            primaryKey: true,
            defaultValue: DataTypes.UUIDV4,
        },
        idempotencyKey: {
            type: DataTypes.UUID,
            allowNull: false,
        },
        operationType: {
            type: DataTypes.STRING(32),
            allowNull: false,
            validate: {
                isIn: [['reply', 'forward', 'compose']],
            },
        },
        actorUserId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Users',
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
        sourceEmailId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Emails',
                key: 'id',
            },
        },
        requestFingerprint: {
            type: DataTypes.STRING(64),
            allowNull: false,
        },
        sendMetadata: {
            type: DataTypes.JSONB,
            allowNull: true,
            comment: 'Recovery-only sender/recipient/subject identity; excludes body and attachment content',
        },
        wireMessageId: {
            type: DataTypes.TEXT,
            allowNull: false,
        },
        status: {
            type: DataTypes.STRING(32),
            allowNull: false,
            defaultValue: 'sending',
            validate: {
                isIn: [['sending', 'sent', 'reconciled', 'unknown', 'failed_retryable', 'failed_terminal']],
            },
        },
        outgoingEmailId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Emails',
                key: 'id',
            },
        },
        attemptCount: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 1,
        },
        smtpAcceptedAt: {
            type: DataTypes.DATE,
            allowNull: true,
        },
        resolvedAt: {
            type: DataTypes.DATE,
            allowNull: true,
        },
        lastErrorCode: {
            type: DataTypes.STRING(80),
            allowNull: true,
        },
        resolutionSource: {
            type: DataTypes.STRING(80),
            allowNull: true,
        },
    }, {
        indexes: [
            { fields: ['idempotencyKey'], unique: true, name: 'outbound_send_attempt_idempotency_key_unique_idx' },
            { fields: ['wireMessageId'], unique: true, name: 'outbound_send_attempt_wire_message_id_unique_idx' },
            { fields: ['outgoingEmailId'], unique: true, name: 'outbound_send_attempt_outgoing_email_id_unique_idx' },
            { fields: ['sourceEmailId'], name: 'outbound_send_attempt_source_email_id_idx' },
            { fields: ['status', 'updatedAt'], name: 'outbound_send_attempt_status_updated_at_idx' },
            { fields: ['accountId', 'createdAt'], name: 'outbound_send_attempt_account_created_at_idx' },
        ],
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
    }, {
        indexes: [
            { fields: [{ name: 'receivedAt', order: 'DESC' }], name: 'email_ticket_received_at_idx' },
            { fields: ['status', { name: 'receivedAt', order: 'DESC' }], name: 'email_ticket_status_received_idx' },
            { fields: ['assignedAt'], name: 'email_ticket_assigned_at_idx' },
            {
                fields: ['resolvedAt'],
                where: { resolutionTime: { [Op.ne]: null } },
                name: 'email_ticket_resolved_at_idx',
            },
        ],
    });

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
    }, {
        indexes: [
            { fields: ['ticketId', 'assignedAt'], name: 'email_ticket_assignment_ticket_assigned_idx' },
            { fields: ['assigneeId', 'assignedAt'], name: 'email_ticket_assignment_assignee_assigned_idx' },
        ],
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
            {
                fields: ['eventAt', 'ticketId'],
                where: { ticketId: { [Op.ne]: null } },
                name: 'email_processing_event_at_ticket_idx',
            },
        ],
    });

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

    const EmailInlineImageRef = sequelize.define('EmailInlineImageRef', {
        refId: {
            type: DataTypes.UUID,
            primaryKey: true,
            defaultValue: DataTypes.UUIDV4,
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
        storageVersion: {
            type: DataTypes.SMALLINT,
            allowNull: false,
            defaultValue: 1,
        },
        sha256: {
            type: DataTypes.CHAR(64),
            allowNull: false,
        },
        mimeType: {
            type: DataTypes.STRING(32),
            allowNull: false,
        },
        ext: {
            type: DataTypes.STRING(8),
            allowNull: false,
        },
        sizeBytes: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        width: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        height: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
    }, {
        tableName: 'EmailInlineImageRefs',
        timestamps: true,
        updatedAt: false,
        indexes: [
            { fields: ['emailId', 'sha256'], unique: true, name: 'email_inline_image_refs_email_sha_unique' },
            { fields: ['sha256'], name: 'email_inline_image_refs_sha256_idx' },
        ],
    });

    const UploadedMediaRecord = sequelize.define('UploadedMediaRecord', {
        storedName: {
            type: DataTypes.STRING(255),
            primaryKey: true,
        },
        uploadedByUserId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Users',
                key: 'id',
            },
            onDelete: 'SET NULL',
        },
        kind: {
            type: DataTypes.STRING(16),
            allowNull: false,
        },
        sha256: {
            type: DataTypes.CHAR(64),
            allowNull: true,
        },
        mimeType: {
            type: DataTypes.STRING(120),
            allowNull: true,
        },
        sizeBytes: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
    }, {
        tableName: 'UploadedMediaRecords',
        timestamps: true,
        updatedAt: false,
        indexes: [
            { fields: ['uploadedByUserId', 'createdAt'], name: 'uploaded_media_records_user_created_idx' },
        ],
    });

    return {
        MailAccount,
        Email,
        EmailInlineImageRef,
        UploadedMediaRecord,
        OutboundSendAttempt,
        EmailImapUidClaim,
        SenderNote,
        EmailCategory,
        EmailTicket,
        EmailTicketAssignment,
        EmailProcessingEvent,
        AuditLog,
    };
};
