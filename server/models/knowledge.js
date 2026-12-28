'use strict';

const { Sequelize } = require('sequelize');

module.exports = function defineKnowledgeModels({ sequelize, DataTypes }) {
    const KnowledgeMailboxSource = sequelize.define('KnowledgeMailboxSource', {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        accountId: { type: DataTypes.INTEGER, allowNull: false, unique: true, references: { model: 'MailAccounts', key: 'id' } },
        knowledgeBaseIds: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        updatedBy: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' } },
    }, {
        tableName: 'KnowledgeMailboxSources',
    });

    const KnowledgeQaMessage = sequelize.define('KnowledgeQaMessage', {
        id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
        emailId: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'Emails', key: 'id' }, onDelete: 'CASCADE' },
        accountId: { type: DataTypes.INTEGER, allowNull: false },
        userId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' } },
        mode: { type: DataTypes.STRING(16), allowNull: false },
        question: { type: DataTypes.TEXT, allowNull: false },
        issues: { type: DataTypes.JSONB, allowNull: true },
        answer: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
        references: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        noMatch: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        topScore: { type: DataTypes.REAL, allowNull: true },
        feedback: { type: DataTypes.STRING(8), allowNull: true },
        feedbackReason: { type: DataTypes.STRING(32), allowNull: true },
        feedbackBy: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        status: { type: DataTypes.STRING(16), allowNull: false },
        errorMessage: { type: DataTypes.TEXT, allowNull: true },
    }, {
        tableName: 'KnowledgeQaMessages',
        indexes: [{ name: 'knowledge_qa_messages_email_created_idx', fields: ['emailId', 'createdAt'] }],
    });

    const KnowledgeDocumentRevision = sequelize.define('KnowledgeDocumentRevision', {
        id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
        knowledgeBaseId: { type: DataTypes.STRING(64), allowNull: false },
        fileName: { type: DataTypes.STRING(255), allowNull: false },
        source: { type: DataTypes.STRING(16), allowNull: false },
        instruction: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
        baseKnowledgeId: { type: DataTypes.STRING(64), allowNull: true },
        baseSha256: { type: DataTypes.CHAR(64), allowNull: true },
        beforeMarkdown: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
        afterMarkdown: { type: DataTypes.TEXT, allowNull: false },
        summary: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
        warnings: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        verifyQuestions: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        candidates: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        status: { type: DataTypes.STRING(16), allowNull: false },
        publishStage: { type: DataTypes.STRING(16), allowNull: true },
        newKnowledgeId: { type: DataTypes.STRING(64), allowNull: true },
        verification: { type: DataTypes.JSONB, allowNull: true },
        error: { type: DataTypes.TEXT, allowNull: true },
        createdBy: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        publishedBy: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        publishedAt: { type: DataTypes.DATE, allowNull: true },
    }, { tableName: 'KnowledgeDocumentRevisions' });

    const KnowledgeGapTopic = sequelize.define('KnowledgeGapTopic', {
        id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
        knowledgeBaseId: { type: DataTypes.STRING(64), allowNull: false },
        title: { type: DataTypes.STRING(200), allowNull: false },
        sampleQuestions: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        signalCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        lastSeenAt: { type: DataTypes.DATE, allowNull: false },
        status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'open' },
        suggestedFileName: { type: DataTypes.STRING(255), allowNull: true },
        resolvedRevisionId: { type: DataTypes.BIGINT, allowNull: true, references: { model: 'KnowledgeDocumentRevisions', key: 'id' }, onDelete: 'SET NULL' },
        resolvedAt: { type: DataTypes.DATE, allowNull: true },
        updatedBy: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
    }, { tableName: 'KnowledgeGapTopics', indexes: [{ name: 'knowledge_gap_topics_scope_idx', fields: ['knowledgeBaseId', 'status'] }] });

    const KnowledgeGapSignal = sequelize.define('KnowledgeGapSignal', {
        id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
        knowledgeBaseId: { type: DataTypes.STRING(64), allowNull: false },
        source: { type: DataTypes.STRING(16), allowNull: false },
        sourceId: { type: DataTypes.STRING(64), allowNull: false },
        question: { type: DataTypes.TEXT, allowNull: false },
        topicId: { type: DataTypes.BIGINT, allowNull: true, references: { model: 'KnowledgeGapTopics', key: 'id' }, onDelete: 'SET NULL' },
    }, { tableName: 'KnowledgeGapSignals', updatedAt: false,
        indexes: [{ unique: true, fields: ['source', 'sourceId'] },
            { name: 'knowledge_gap_signals_pending_idx', fields: ['createdAt', 'id'], where: { topicId: null } },
            { name: 'knowledge_gap_signals_topic_idx', fields: ['topicId', 'createdAt'] }] });

    const KnowledgeBinding = sequelize.define('KnowledgeBinding', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        accountId: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'MailAccounts', key: 'id' }, onDelete: 'RESTRICT' },
        tenantId: { type: DataTypes.DECIMAL(20, 0), allowNull: false },
        agentId: { type: DataTypes.UUID, allowNull: false },
        knowledgeBaseIds: { type: DataTypes.JSONB, allowNull: false },
        credentialRef: { type: DataTypes.STRING(128), allowNull: false },
        bindingVersion: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        policyFingerprint: { type: DataTypes.STRING(64), allowNull: false },
    }, {
        tableName: 'KnowledgeBindings',
        indexes: [
            { name: 'KnowledgeBindings_unique_0', unique: true, fields: ["accountId"] },
        ],
    });

    const KnowledgeScopeControl = sequelize.define('KnowledgeScopeControl', {
        id: { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, defaultValue: 1 },
        scopeRevision: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        lastAuditId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'AuditLogs', key: 'id' }, onDelete: 'RESTRICT' },
    }, {
        tableName: 'KnowledgeScopeControl',
        createdAt: false,
    });

    const KnowledgeScopeGrant = sequelize.define('KnowledgeScopeGrant', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        accountId: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'MailAccounts', key: 'id' }, onDelete: 'RESTRICT' },
        groupId: { type: DataTypes.BIGINT, allowNull: true, references: { model: 'PersonnelGroups', key: 'id' }, onDelete: 'RESTRICT' },
        userId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'RESTRICT' },
        scope: { type: DataTypes.STRING(8), allowNull: false },
    }, {
        tableName: 'KnowledgeScopeGrants',
        indexes: [
            { name: 'KnowledgeScopeGrants_partial_0', unique: true, fields: ["accountId", "groupId"], where: Sequelize.literal("\"groupId\" IS NOT NULL") },
            { name: 'KnowledgeScopeGrants_partial_1', unique: true, fields: ["accountId", "userId"], where: Sequelize.literal("\"userId\" IS NOT NULL") },
        ],
    });

    const KnowledgeIdentityLink = sequelize.define('KnowledgeIdentityLink', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        userId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        employeeIdentityId: { type: DataTypes.BIGINT, allowNull: true, references: { model: 'EmployeeIdentities', key: 'id' }, onDelete: 'RESTRICT' },
        subject: { type: DataTypes.UUID, allowNull: false },
        source: { type: DataTypes.STRING(32), allowNull: false },
        identityNamespace: { type: DataTypes.STRING(16), allowNull: false },
        weknoraUserId: { type: DataTypes.UUID, allowNull: true },
        invalidatedAt: { type: DataTypes.DATE, allowNull: true },
    }, {
        tableName: 'KnowledgeIdentityLinks',
        indexes: [
            { name: 'KnowledgeIdentityLinks_unique_0', unique: true, fields: ["source", "identityNamespace", "subject"] },
            { name: 'KnowledgeIdentityLinks_partial_0', unique: true, fields: ["userId"], where: Sequelize.literal("\"invalidatedAt\" IS NULL AND \"userId\" IS NOT NULL") },
        ],
    });

    const KnowledgeConversationHead = sequelize.define('KnowledgeConversationHead', {
        userId: { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, references: { model: 'Users', key: 'id' }, onDelete: 'RESTRICT' },
        emailId: { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, references: { model: 'Emails', key: 'id' }, onDelete: 'RESTRICT' },
        generation: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        conversationId: { type: DataTypes.UUID, allowNull: true, references: { model: 'KnowledgeConversations', key: 'id' }, onDelete: 'RESTRICT' },
        status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'empty' },
        resetOperationId: { type: DataTypes.UUID, allowNull: true, references: { model: 'KnowledgeOperations', key: 'id' }, onDelete: 'RESTRICT' },
    }, {
        tableName: 'KnowledgeConversationHeads',
        createdAt: false,
    });

    const KnowledgeOperation = sequelize.define('KnowledgeOperation', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        userId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        ownerScope: { type: DataTypes.STRING(256), allowNull: false },
        operationType: { type: DataTypes.STRING(32), allowNull: false },
        clientRequestId: { type: DataTypes.UUID, allowNull: false },
        payloadHash: { type: DataTypes.STRING(64), allowNull: false },
        status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'pending' },
        resultId: { type: DataTypes.UUID, allowNull: true },
        expiresAt: { type: DataTypes.DATE, allowNull: true },
        conversationId: { type: DataTypes.UUID, allowNull: true, references: { model: 'KnowledgeConversations', key: 'id' }, onDelete: 'RESTRICT' },
        payloadJson: { type: DataTypes.JSONB, allowNull: true },
        payloadCanonical: { type: DataTypes.TEXT, allowNull: true },
        bodyCleared: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        bodyClearedAt: { type: DataTypes.DATE, allowNull: true },
        lifecycleEpoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
    }, {
        tableName: 'KnowledgeOperations',
        indexes: [
            { name: 'KnowledgeOperations_unique_0', unique: true, fields: ["ownerScope", "operationType", "clientRequestId"] },
        ],
    });

    const KnowledgeConversation = sequelize.define('KnowledgeConversation', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        userId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        emailId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Emails', key: 'id' }, onDelete: 'SET NULL' },
        accountId: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'MailAccounts', key: 'id' }, onDelete: 'RESTRICT' },
        subject: { type: DataTypes.UUID, allowNull: false },
        tenantId: { type: DataTypes.DECIMAL(20, 0), allowNull: false },
        bindingId: { type: DataTypes.UUID, allowNull: false, references: { model: 'KnowledgeBindings', key: 'id' }, onDelete: 'RESTRICT' },
        bindingVersion: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        generation: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        upstreamSessionId: { type: DataTypes.UUID, allowNull: true },
        status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'active' },
        contextVersion: { type: DataTypes.STRING(64), allowNull: true },
        lastBusinessActivityAt: { type: DataTypes.DATE, allowNull: false },
        invalidatedAt: { type: DataTypes.DATE, allowNull: true },
        invalidationReason: { type: DataTypes.STRING(32), allowNull: true },
        lifecycleEpoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        sessionAdmissionJson: { type: DataTypes.JSONB, allowNull: true },
        sessionAdmissionCanonical: { type: DataTypes.TEXT, allowNull: true },
        sessionAdmissionPreimageJson: { type: DataTypes.JSONB, allowNull: true },
        sessionRequestFingerprint: { type: DataTypes.STRING(64), allowNull: true },
        sessionAdmissionWireHash: { type: DataTypes.STRING(64), allowNull: true },
        sessionAdmissionCommittedAt: { type: DataTypes.DATE, allowNull: true },
        bodyCleared: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        bodyClearedAt: { type: DataTypes.DATE, allowNull: true },
    }, {
        tableName: 'KnowledgeConversations',
        indexes: [
            { name: 'KnowledgeConversations_unique_0', unique: true, fields: ["subject", "tenantId", "id"] },
            { name: 'KnowledgeConversations_unique_1', unique: true, fields: ["id", "userId", "emailId", "generation"] },
            { name: 'KnowledgeConversations_partial_0', unique: true, fields: ["userId", "emailId", "generation"], where: Sequelize.literal("\"userId\" IS NOT NULL AND \"emailId\" IS NOT NULL") },
        ],
    });

    const KnowledgeTurn = sequelize.define('KnowledgeTurn', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        conversationId: { type: DataTypes.UUID, allowNull: false, references: { model: 'KnowledgeConversations', key: 'id' }, onDelete: 'RESTRICT' },
        clientRequestId: { type: DataTypes.UUID, allowNull: false },
        payloadHash: { type: DataTypes.STRING(64), allowNull: false },
        upstreamRunId: { type: DataTypes.UUID, allowNull: false },
        status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'queued' },
        upstreamOutcome: { type: DataTypes.STRING(16), allowNull: true },
        executionStopped: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        maySubmitted: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        deadline: { type: DataTypes.DATE, allowNull: false },
        question: { type: DataTypes.TEXT, allowNull: true },
        answer: { type: DataTypes.TEXT, allowNull: true },
        referencesJson: { type: DataTypes.JSONB, allowNull: true },
        evidenceJson: { type: DataTypes.JSONB, allowNull: true },
        usageJson: { type: DataTypes.JSONB, allowNull: true },
        contextOrigin: { type: DataTypes.STRING(16), allowNull: true },
        contextVersion: { type: DataTypes.STRING(64), allowNull: true },
        sourceHash: { type: DataTypes.STRING(64), allowNull: true },
        translationHash: { type: DataTypes.STRING(64), allowNull: true },
        confirmedContext: { type: DataTypes.TEXT, allowNull: true },
        sourceSetFingerprint: { type: DataTypes.STRING(64), allowNull: true },
        reasonCode: { type: DataTypes.STRING(32), allowNull: true },
        completedAt: { type: DataTypes.DATE, allowNull: true },
        runAdmissionJson: { type: DataTypes.JSONB, allowNull: true },
        runAdmissionCanonical: { type: DataTypes.TEXT, allowNull: true },
        runAdmissionPreimageJson: { type: DataTypes.JSONB, allowNull: true },
        requestFingerprint: { type: DataTypes.STRING(64), allowNull: true },
        admissionWireHash: { type: DataTypes.STRING(64), allowNull: true },
        admissionCommittedAt: { type: DataTypes.DATE, allowNull: true },
        bodyCleared: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        bodyClearedAt: { type: DataTypes.DATE, allowNull: true },
        lifecycleEpoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
    }, {
        tableName: 'KnowledgeTurns',
        indexes: [
            { name: 'KnowledgeTurns_unique_0', unique: true, fields: ["upstreamRunId"] },
            { name: 'KnowledgeTurns_unique_1', unique: true, fields: ["conversationId", "clientRequestId"] },
            { name: 'KnowledgeTurns_partial_0', unique: true, fields: ["conversationId"], where: Sequelize.literal("\"status\" IN ('queued','running','cancel_requested')") },
            { name: 'KnowledgeTurns_recovery_idx', fields: ['maySubmitted', 'executionStopped', 'deadline'] },
        ],
    });

    const KnowledgePolish = sequelize.define('KnowledgePolish', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        sourceTurnId: { type: DataTypes.UUID, allowNull: false, references: { model: 'KnowledgeTurns', key: 'id' }, onDelete: 'RESTRICT' },
        operationId: { type: DataTypes.UUID, allowNull: false, references: { model: 'KnowledgeOperations', key: 'id' }, onDelete: 'RESTRICT' },
        sourceHash: { type: DataTypes.STRING(64), allowNull: false },
        polishVersion: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'queued' },
        executionStopped: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        deadline: { type: DataTypes.DATE, allowNull: false },
        targetLanguage: { type: DataTypes.STRING(64), allowNull: true },
        reply: { type: DataTypes.TEXT, allowNull: true },
        zhReview: { type: DataTypes.TEXT, allowNull: true },
        differencesJson: { type: DataTypes.JSONB, allowNull: true },
        differenceHash: { type: DataTypes.STRING(64), allowNull: true },
        usageJson: { type: DataTypes.JSONB, allowNull: true },
        completedAt: { type: DataTypes.DATE, allowNull: true },
        bodyCleared: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        bodyClearedAt: { type: DataTypes.DATE, allowNull: true },
        lifecycleEpoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
    }, {
        tableName: 'KnowledgePolishes',
        indexes: [
            { name: 'KnowledgePolishes_unique_0', unique: true, fields: ["operationId"] },
        ],
    });

    const KnowledgeAdoption = sequelize.define('KnowledgeAdoption', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        operationId: { type: DataTypes.UUID, allowNull: false, references: { model: 'KnowledgeOperations', key: 'id' }, onDelete: 'RESTRICT' },
        polishId: { type: DataTypes.UUID, allowNull: false, references: { model: 'KnowledgePolishes', key: 'id' }, onDelete: 'RESTRICT' },
        userId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL' },
        polishVersion: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        sourceHash: { type: DataTypes.STRING(64), allowNull: false },
        reviewedReply: { type: DataTypes.TEXT, allowNull: true },
        reviewedContentHash: { type: DataTypes.STRING(64), allowNull: false },
        reviewRevision: { type: DataTypes.BIGINT, allowNull: false },
        differenceConfirmationHash: { type: DataTypes.STRING(64), allowNull: true },
        draftInstanceId: { type: DataTypes.UUID, allowNull: false },
        draftRevision: { type: DataTypes.BIGINT, allowNull: false },
        reviewOperationId: { type: DataTypes.UUID, allowNull: false },
        insertionMode: { type: DataTypes.STRING(8), allowNull: false },
        status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'prepared' },
        prepareExpiresAt: { type: DataTypes.DATE, allowNull: false },
        lastValidatedAt: { type: DataTypes.DATE, allowNull: true },
        sourceSetFingerprint: { type: DataTypes.STRING(64), allowNull: true },
        permitExpiresAt: { type: DataTypes.DATE, allowNull: true },
        bodyCleared: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        bodyClearedAt: { type: DataTypes.DATE, allowNull: true },
        lifecycleEpoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
    }, {
        tableName: 'KnowledgeAdoptions',
        indexes: [
            { name: 'KnowledgeAdoptions_unique_0', unique: true, fields: ["operationId"] },
        ],
    });

    const KnowledgeCleanupJob = sequelize.define('KnowledgeCleanupJob', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.DECIMAL(20, 0), allowNull: false },
        subject: { type: DataTypes.UUID, allowNull: false },
        conversationRef: { type: DataTypes.UUID, allowNull: false },
        upstreamSessionId: { type: DataTypes.UUID, allowNull: true },
        runIds: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        lifecycleEpoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: '0' },
        reasonCode: { type: DataTypes.STRING(32), allowNull: false },
        status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'pending' },
        attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        nextAttemptAt: { type: DataTypes.DATE, allowNull: true },
        lastErrorCode: { type: DataTypes.STRING(64), allowNull: true },
        sealedAt: { type: DataTypes.DATE, allowNull: true },
        purgedAt: { type: DataTypes.DATE, allowNull: true },
    }, {
        tableName: 'KnowledgeCleanupJobs',
        indexes: [
            { name: 'KnowledgeCleanupJobs_unique_0', unique: true, fields: ["tenantId", "subject", "conversationRef", "lifecycleEpoch"] },
            { name: 'KnowledgeCleanupJobs_pending_idx', fields: ['status', 'nextAttemptAt'] },
        ],
    });

    const KnowledgeIdentitySyncJob = sequelize.define('KnowledgeIdentitySyncJob', {
        id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        subject: { type: DataTypes.UUID, allowNull: false },
        identityNamespace: { type: DataTypes.STRING(16), allowNull: false },
        authorizationVersion: { type: DataTypes.BIGINT, allowNull: false },
        scopeRevision: { type: DataTypes.BIGINT, allowNull: false },
        operation: { type: DataTypes.STRING(16), allowNull: false },
        targetType: { type: DataTypes.STRING(16), allowNull: false },
        targetRef: { type: DataTypes.STRING(64), allowNull: false },
        projectionJson: { type: DataTypes.JSONB, allowNull: true },
        status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'pending' },
        attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        nextAttemptAt: { type: DataTypes.DATE, allowNull: true },
        lastErrorCode: { type: DataTypes.STRING(64), allowNull: true },
    }, {
        tableName: 'KnowledgeIdentitySyncJobs',
        indexes: [
            { name: 'KnowledgeIdentitySyncJobs_unique_0', unique: true, fields: ["subject", "identityNamespace", "authorizationVersion", "scopeRevision", "operation", "targetType", "targetRef"] },
        ],
    });

    return {
        KnowledgeMailboxSource,
        KnowledgeQaMessage,
        KnowledgeDocumentRevision,
        KnowledgeGapTopic,
        KnowledgeGapSignal,
        KnowledgeBinding,
        KnowledgeScopeControl,
        KnowledgeScopeGrant,
        KnowledgeIdentityLink,
        KnowledgeConversationHead,
        KnowledgeOperation,
        KnowledgeConversation,
        KnowledgeTurn,
        KnowledgePolish,
        KnowledgeAdoption,
        KnowledgeCleanupJob,
        KnowledgeIdentitySyncJob,
    };
};
