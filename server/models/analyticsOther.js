'use strict';

module.exports = function defineAnalyticsOtherModels({ sequelize, DataTypes }) {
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
        // 分享token（按需签发的高强度随机码）
        shareToken: {
            type: DataTypes.STRING(64),
            allowNull: true,
            // Note: unique constraint defined in indexes below
            comment: '分享链接token',
        },
        shareExpiresAt: {
            type: DataTypes.DATE,
            allowNull: true,
            comment: '分享链接过期时间',
        },
        shareCreatedAt: {
            type: DataTypes.DATE,
            allowNull: true,
            comment: '分享链接创建时间',
        },
        shareCreatedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Users',
                key: 'id',
            },
        },
        shareRevokedAt: {
            type: DataTypes.DATE,
            allowNull: true,
            comment: '分享链接撤销时间',
        },
        shareRevokedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Users',
                key: 'id',
            },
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
            {
                fields: [sequelize.literal('lower("senderEmail")')],
                name: 'dispute_query_log_lower_sender_idx',
            },
        ],
    });

    const ExternalApiKey = sequelize.define('ExternalApiKey', {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true,
        },
        name: {
            type: DataTypes.STRING(100),
            allowNull: false,
            comment: '密钥名称（如：外部合作方）',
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
            comment: '密钥前缀（用于展示识别）',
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

    const AnalyticsAccountScopeGrant = sequelize.define('AnalyticsAccountScopeGrant', {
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
        groupId: {
            type: DataTypes.BIGINT,
            allowNull: true,
            references: {
                model: 'PersonnelGroups',
                key: 'id',
            },
        },
        userId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: {
                model: 'Users',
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
    }, {
        tableName: 'AnalyticsAccountScopeGrants',
    });

    return {
        AnalyticsReport,
        AnalyticsAccountScopeGrant,
        DisputeQueryLog,
        ExternalApiKey,
        ExternalApiLog,
        ReplyFaq,
        ReplyFaqRevision,
    };
};
