'use strict';

module.exports = function associateModels(models) {
    const {
        User,
        EmployeeIdentity,
        MailAccount,
        Email,
        EmailInlineImageRef,
        UploadedMediaRecord,
        OutboundSendAttempt,
        EmailImapUidClaim,
        BotNotificationIngressFact,
        BotNotificationEvent,
        SenderNote,
        EmailTicket,
        EmailTicketAssignment,
        EmailProcessingEvent,
        AuditLog,
        PersonnelGroup,
        PersonnelGroupPermission,
        PersonnelGroupMembership,
        PersonnelAdditionalGroupAccess,
        PersonnelPermissionOverride,
        PersonnelAuthorizationMutation,
        PersonnelAuthorizationControl,
        KnowledgeBinding,
        KnowledgeConversation,
        KnowledgeTurn,
        KnowledgePolish,
        AnalyticsReport,
        AnalyticsAccountScopeGrant,
        DisputeQueryLog,
        ExternalApiKey,
        ExternalApiLog,
        QualityReviewBatch,
        QualityReviewCase,
        ReplyFaq,
        ReplyFaqRevision,
        BotNotificationConfig,
        BotNotificationRobot,
        BotNotificationRobotVersion,
        BotNotificationRobotVersionAccount,
        BotNotificationBatch,
        BotNotificationAnalysisJob,
        BotNotificationDelivery,
        BotNotificationTest,
    } = models;

        BotNotificationRobot.hasMany(BotNotificationRobotVersion, { foreignKey: 'robotId', as: 'versions' });
        BotNotificationRobotVersion.belongsTo(BotNotificationRobot, { foreignKey: 'robotId', as: 'robot' });
        BotNotificationRobotVersion.hasMany(BotNotificationRobotVersionAccount, { foreignKey: 'versionId', as: 'accounts' });
        BotNotificationDelivery.belongsTo(BotNotificationRobot, { foreignKey: 'robotId', as: 'robot' });
        BotNotificationDelivery.belongsTo(BotNotificationRobotVersion, { foreignKey: 'robotVersionId', as: 'robotVersion' });
        BotNotificationDelivery.belongsTo(BotNotificationBatch, { foreignKey: 'batchId', as: 'batch' });
        BotNotificationDelivery.belongsTo(BotNotificationAnalysisJob, { foreignKey: 'analysisJobId', as: 'analysisJob' });
        BotNotificationDelivery.belongsTo(BotNotificationDelivery, { foreignKey: 'parentDeliveryId', as: 'parentDelivery' });
        BotNotificationBatch.hasMany(BotNotificationDelivery, { foreignKey: 'batchId', as: 'deliveries' });
        BotNotificationAnalysisJob.hasMany(BotNotificationDelivery, { foreignKey: 'analysisJobId', as: 'deliveries' });
        BotNotificationRobot.hasMany(BotNotificationDelivery, { foreignKey: 'robotId', as: 'deliveries' });
        BotNotificationTest.belongsTo(BotNotificationRobot, { foreignKey: 'robotId', as: 'robot' });

    Email.belongsTo(MailAccount, { foreignKey: 'accountId' });
    Email.belongsTo(User, { foreignKey: 'assignedTo', as: 'assignee' });
    Email.belongsTo(User, { foreignKey: 'sentBy', as: 'sender' }); // For outgoing emails
    Email.hasMany(EmailInlineImageRef, { foreignKey: 'emailId', as: 'inlineImageRefs', onDelete: 'CASCADE' });
    EmailInlineImageRef.belongsTo(Email, { foreignKey: 'emailId', as: 'email', onDelete: 'CASCADE' });
    UploadedMediaRecord.belongsTo(User, { foreignKey: 'uploadedByUserId', as: 'uploader', onDelete: 'SET NULL' });
    User.hasMany(UploadedMediaRecord, { foreignKey: 'uploadedByUserId', as: 'uploadedMediaRecords' });
    MailAccount.hasMany(Email, { foreignKey: 'accountId' });
    OutboundSendAttempt.belongsTo(User, { foreignKey: 'actorUserId', as: 'actor' });
    OutboundSendAttempt.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    OutboundSendAttempt.belongsTo(Email, { foreignKey: 'sourceEmailId', as: 'sourceEmail' });
    OutboundSendAttempt.belongsTo(Email, { foreignKey: 'outgoingEmailId', as: 'outgoingEmail' });
    User.hasMany(OutboundSendAttempt, { foreignKey: 'actorUserId', as: 'outboundSendAttempts' });
    MailAccount.hasMany(OutboundSendAttempt, { foreignKey: 'accountId', as: 'outboundSendAttempts' });
    Email.hasMany(OutboundSendAttempt, { foreignKey: 'sourceEmailId', as: 'outboundSendAttempts' });
    Email.hasOne(OutboundSendAttempt, { foreignKey: 'outgoingEmailId', as: 'outboundSendAttempt' });
    MailAccount.belongsTo(User, { foreignKey: 'removedBy', as: 'remover' });
    User.hasMany(Email, { foreignKey: 'assignedTo' });
    EmployeeIdentity.belongsTo(User, { foreignKey: 'userId', as: 'user' });
    EmployeeIdentity.belongsTo(User, { foreignKey: 'mergedIntoUserId', as: 'mergedIntoUser' });
    User.hasMany(EmployeeIdentity, { foreignKey: 'userId', as: 'employeeIdentities' });
    User.hasMany(Email, {
        foreignKey: 'accountId',
    });
    EmailImapUidClaim.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
    EmailImapUidClaim.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    Email.hasMany(EmailImapUidClaim, { foreignKey: 'emailId', as: 'imapUidClaims' });
    MailAccount.hasMany(EmailImapUidClaim, { foreignKey: 'accountId', as: 'imapUidClaims' });
    BotNotificationIngressFact.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
    BotNotificationIngressFact.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    Email.hasOne(BotNotificationIngressFact, { foreignKey: 'emailId', as: 'botNotificationIngressFact' });
    MailAccount.hasMany(BotNotificationIngressFact, { foreignKey: 'accountId', as: 'botNotificationIngressFacts' });
    BotNotificationEvent.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
    BotNotificationEvent.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    BotNotificationEvent.belongsTo(BotNotificationBatch, { foreignKey: 'batchId', as: 'batch' });
    BotNotificationBatch.hasMany(BotNotificationEvent, { foreignKey: 'batchId', as: 'events' });
    BotNotificationBatch.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    BotNotificationAnalysisJob.belongsTo(BotNotificationBatch, {
        foreignKey: 'batchId',
        as: 'batch',
        onDelete: 'RESTRICT',
        onUpdate: 'CASCADE',
    });
    BotNotificationBatch.hasMany(BotNotificationAnalysisJob, {
        foreignKey: 'batchId',
        as: 'analysisJobs',
        onDelete: 'RESTRICT',
        onUpdate: 'CASCADE',
    });
    BotNotificationConfig.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
    Email.hasOne(BotNotificationEvent, { foreignKey: 'emailId', as: 'botNotificationEvent' });
    MailAccount.hasMany(BotNotificationEvent, { foreignKey: 'accountId', as: 'botNotificationEvents' });
    MailAccount.hasMany(BotNotificationBatch, { foreignKey: 'accountId', as: 'botNotificationBatches' });

    SenderNote.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    SenderNote.belongsTo(Email, { foreignKey: 'sourceEmailId', as: 'sourceEmail' });
    SenderNote.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
    SenderNote.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
    MailAccount.hasMany(SenderNote, { foreignKey: 'accountId', as: 'senderNotes' });
    Email.hasMany(SenderNote, { foreignKey: 'sourceEmailId', as: 'senderNotes' });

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

    User.hasMany(PersonnelPermissionOverride, { foreignKey: 'userId', as: 'permissionOverrides' });

    PersonnelGroup.hasMany(PersonnelGroupPermission, { foreignKey: 'groupId', as: 'permissions' });
    PersonnelGroupPermission.belongsTo(PersonnelGroup, { foreignKey: 'groupId', as: 'group' });
    PersonnelGroup.hasMany(PersonnelGroupMembership, { foreignKey: 'groupId', as: 'memberships' });
    PersonnelGroupMembership.belongsTo(PersonnelGroup, { foreignKey: 'groupId', as: 'group' });
    PersonnelGroupMembership.belongsTo(User, { foreignKey: 'userId', as: 'user' });
    User.hasOne(PersonnelGroupMembership, { foreignKey: 'userId', as: 'personnelGroupMembership' });
    PersonnelGroup.hasMany(PersonnelAdditionalGroupAccess, { foreignKey: 'groupId', as: 'additionalAccesses' });
    PersonnelAdditionalGroupAccess.belongsTo(PersonnelGroup, { foreignKey: 'groupId', as: 'group' });
    PersonnelAdditionalGroupAccess.belongsTo(User, { foreignKey: 'userId', as: 'user' });
    PersonnelAdditionalGroupAccess.belongsTo(User, { foreignKey: 'grantedBy', as: 'grantor' });
    PersonnelAdditionalGroupAccess.belongsTo(User, { foreignKey: 'revokedBy', as: 'revoker' });
    User.hasMany(PersonnelAdditionalGroupAccess, { foreignKey: 'userId', as: 'additionalGroupAccesses' });
    PersonnelAuthorizationControl.belongsTo(PersonnelGroup, { foreignKey: 'defaultCustomerServiceGroupId', as: 'defaultCustomerServiceGroup' });
    PersonnelAuthorizationControl.belongsTo(PersonnelAuthorizationMutation, { foreignKey: 'lastMutationId', as: 'lastMutation' });
    PersonnelAuthorizationMutation.belongsTo(AuditLog, { foreignKey: 'auditLogId', as: 'auditLog' });
    PersonnelAuthorizationMutation.belongsTo(User, { foreignKey: 'actorUserId', as: 'actor' });

    KnowledgeConversation.hasMany(KnowledgeTurn, { foreignKey: 'conversationId', as: 'turns' });

    KnowledgeTurn.belongsTo(KnowledgeConversation, { foreignKey: 'conversationId', as: 'conversation', onDelete: 'RESTRICT' });

    KnowledgeConversation.belongsTo(KnowledgeBinding, { foreignKey: 'bindingId', as: 'binding', onDelete: 'RESTRICT' });

    KnowledgePolish.belongsTo(KnowledgeTurn, { foreignKey: 'sourceTurnId', as: 'sourceTurn', onDelete: 'RESTRICT' });

    AnalyticsReport.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    AnalyticsReport.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
    AnalyticsReport.belongsTo(User, { foreignKey: 'shareCreatedBy', as: 'shareCreator' });
    AnalyticsReport.belongsTo(User, { foreignKey: 'shareRevokedBy', as: 'shareRevoker' });

    AnalyticsAccountScopeGrant.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    AnalyticsAccountScopeGrant.belongsTo(PersonnelGroup, { foreignKey: 'groupId', as: 'group' });
    AnalyticsAccountScopeGrant.belongsTo(User, { foreignKey: 'userId', as: 'user' });
    AnalyticsAccountScopeGrant.belongsTo(User, { foreignKey: 'createdBy', as: 'grantor' });

    DisputeQueryLog.belongsTo(Email, { foreignKey: 'emailId', as: 'email' });
    Email.hasMany(DisputeQueryLog, { foreignKey: 'emailId', as: 'disputeQueryLogs' });

    ExternalApiKey.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
    ExternalApiKey.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });

    ExternalApiLog.belongsTo(ExternalApiKey, { foreignKey: 'apiKeyId', as: 'apiKey' });
    ExternalApiLog.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    ExternalApiKey.hasMany(ExternalApiLog, { foreignKey: 'apiKeyId', as: 'logs' });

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

    ReplyFaq.belongsTo(MailAccount, { foreignKey: 'accountId', as: 'account' });
    ReplyFaq.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
    ReplyFaq.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
    MailAccount.hasMany(ReplyFaq, { foreignKey: 'accountId', as: 'replyFaqs' });
    ReplyFaq.hasMany(ReplyFaqRevision, { foreignKey: 'faqId', as: 'revisions' });
    ReplyFaqRevision.belongsTo(ReplyFaq, { foreignKey: 'faqId', as: 'faq' });
    ReplyFaqRevision.belongsTo(User, { foreignKey: 'createdBy', as: 'actor' });
};
