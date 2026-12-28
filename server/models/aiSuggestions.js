'use strict';

const { Op } = require('sequelize');

module.exports = function defineAiSuggestionsModels({ sequelize, DataTypes }) {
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

    const ReplySuggestionSettings = sequelize.define('ReplySuggestionSettings', {
        accountId: { type: DataTypes.INTEGER, primaryKey: true, references: { model: 'MailAccounts', key: 'id' }, onUpdate: 'CASCADE' },
        suggestionsEnabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        dailyCap: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 200 },
        updatedBy: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
    }, { tableName: 'ReplySuggestionSettings' });

    const ReplySuggestion = sequelize.define('ReplySuggestion', {
        id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
        emailId: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'Emails', key: 'id' }, onDelete: 'CASCADE' },
        accountId: { type: DataTypes.INTEGER, allowNull: false },
        status: { type: DataTypes.STRING(16), allowNull: false },
        skipReason: { type: DataTypes.STRING(32), allowNull: true },
        customerKey: { type: DataTypes.STRING(320), allowNull: false },
        bodyHash: { type: DataTypes.CHAR(64), allowNull: false },
        relatedEmailIds: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        mergedIntoId: { type: DataTypes.BIGINT, allowNull: true },
        contactCount: { type: DataTypes.SMALLINT, allowNull: false, defaultValue: 1 },
        generationCheckpoint: { type: DataTypes.JSONB, allowNull: true },
        executionGeneration: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        attempts: { type: DataTypes.SMALLINT, allowNull: false, defaultValue: 0 },
        notBefore: { type: DataTypes.DATE, allowNull: false },
        startedAt: { type: DataTypes.DATE, allowNull: true },
        issues: { type: DataTypes.JSONB, allowNull: true },
        coverage: { type: DataTypes.STRING(8), allowNull: true },
        riskLevel: { type: DataTypes.STRING(8), allowNull: true },
        riskReason: { type: DataTypes.STRING(32), allowNull: true },
        confidence: { type: DataTypes.REAL, allowNull: true },
        predictedCategory: { type: DataTypes.STRING(100), allowNull: true },
        chineseAnswer: { type: DataTypes.TEXT, allowNull: true },
        caseDetail: { type: DataTypes.JSONB, allowNull: true },
        shadowJudgement: { type: DataTypes.JSONB, allowNull: true },
        customerDraft: { type: DataTypes.TEXT, allowNull: true },
        customerLanguage: { type: DataTypes.STRING(16), allowNull: true },
        intent: { type: DataTypes.STRING(24), allowNull: true },
        previousAutoReply: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        references: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        outcome: { type: DataTypes.STRING(16), allowNull: true },
        outcomeSimilarity: { type: DataTypes.REAL, allowNull: true },
        rejectReason: { type: DataTypes.STRING(32), allowNull: true },
        finalCategory: { type: DataTypes.STRING(100), allowNull: true },
        insertedBy: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        insertedAt: { type: DataTypes.DATE, allowNull: true },
        outcomeAt: { type: DataTypes.DATE, allowNull: true },
        error: { type: DataTypes.TEXT, allowNull: true },
    }, { tableName: 'ReplySuggestions', indexes: [
        { name: 'ReplySuggestions_one_active', unique: true, fields: ['emailId'], where: { status: { [Op.in]: ['pending', 'running', 'ready'] } } },
        { name: 'ReplySuggestions_queue', fields: ['status', 'notBefore'] },
        { name: 'ReplySuggestions_stats', fields: ['accountId', 'createdAt'] },
        { name: 'ReplySuggestions_customer', fields: ['accountId', 'customerKey', 'createdAt'] },
        { name: 'ReplySuggestions_budget', fields: ['accountId', 'startedAt'] },
        { name: 'reply_suggestions_email_id_desc_idx', fields: ['emailId', { name: 'id', order: 'DESC' }] },
        {
            name: 'reply_suggestions_shadow_pending_idx',
            fields: ['outcomeAt', 'id'],
            where: { status: 'ready', outcomeAt: { [Op.ne]: null }, shadowJudgement: null },
        },
        {
            name: 'reply_suggestions_running_updated_idx',
            fields: ['updatedAt'],
            where: { status: 'running' },
        },
    ] });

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
        executionGeneration: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        leaseExpiresAt: { type: DataTypes.DATE, allowNull: true },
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
            {
                name: 'translation_job_active_queue_idx',
                fields: [
                    { name: 'force', order: 'DESC' },
                    sequelize.literal('"nextRunAt" ASC NULLS FIRST'),
                    { name: 'updatedAt', order: 'ASC' },
                    { name: 'id', order: 'ASC' },
                ],
                where: { status: { [Op.in]: ['queued', 'retrying'] } },
            },
            {
                name: 'translation_job_email_type_updated_idx',
                fields: ['emailId', 'type', { name: 'updatedAt', order: 'DESC' }],
            },
        ],
    });

    const TokenUsageLog = sequelize.define('TokenUsageLog', {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true,
        },
        stage: DataTypes.STRING(64),
        usageSource: DataTypes.STRING(16),
        usedFallback: DataTypes.BOOLEAN,
        durationMs: DataTypes.INTEGER,
        queueWaitMs: DataTypes.INTEGER,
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
            {
                fields: ['emailId'],
                where: { emailId: { [Op.ne]: null } },
                name: 'token_usage_log_email_id_idx',
            },
        ],
    });

    return {
        TranslationCache,
        ReplySuggestionSettings,
        ReplySuggestion,
        ThreadSummaryCache,
        TranslationJob,
        TokenUsageLog,
    };
};
