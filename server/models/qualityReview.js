'use strict';

module.exports = function defineQualityReviewModels({ sequelize, DataTypes }) {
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

    return {
        QualityReviewBatch,
        QualityReviewCase,
    };
};
