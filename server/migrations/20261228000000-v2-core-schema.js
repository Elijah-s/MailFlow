'use strict';

const { QueryTypes } = require('sequelize');
const {
    GROUP_KINDS,
    TIERS,
    getPermissionCatalog,
    buildInitialGrantSets,
} = require('../authorization/permissionCatalog');

const MIGRATION_ID = '20261228000000-v2-core-schema';

const CORE_DDL_STATEMENTS = Object.freeze([
  "CREATE EXTENSION IF NOT EXISTS pg_trgm;",
  "DO $$ BEGIN CREATE TYPE \"public\".\"enum_Users_role\" AS ENUM('superadmin', 'admin', 'agent'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
  "DO $$ BEGIN CREATE TYPE \"public\".\"enum_Users_department\" AS ENUM('operations', 'support', 'agent'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
  "CREATE TABLE IF NOT EXISTS \"Users\" (\"id\"  SERIAL , \"username\" VARCHAR(255) NOT NULL, \"password\" VARCHAR(255) NOT NULL, \"role\" \"public\".\"enum_Users_role\" NOT NULL DEFAULT 'agent' , \"department\" \"public\".\"enum_Users_department\" DEFAULT 'agent' , \"displayName\" VARCHAR(255) NOT NULL, \"avatar\" VARCHAR(255) , \"employeeId\" VARCHAR(255) , \"isActive\" BOOLEAN NOT NULL DEFAULT true , \"deactivatedAt\" TIMESTAMP WITH TIME ZONE, \"deactivatedBy\" INTEGER, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"Users\".\"role\" IS '角色：superadmin=超级管理员, admin=管理员, agent=客服（兼容旧数据）'; COMMENT ON COLUMN \"Users\".\"department\" IS '分组：operations=运营组, support=支持组, agent=客服组'; COMMENT ON COLUMN \"Users\".\"avatar\" IS '用户头像 URL 路径'; COMMENT ON COLUMN \"Users\".\"employeeId\" IS '可选外部员工编号'; COMMENT ON COLUMN \"Users\".\"isActive\" IS '停用用户不可通过任何认证方式进入系统';",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"user_username_unique_idx\" ON \"Users\" (\"username\")",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"user_employee_id_unique_idx\" ON \"Users\" (\"employeeId\")",
  "DO $$ BEGIN CREATE TYPE \"public\".\"enum_EmployeeIdentities_state\" AS ENUM('active', 'disabled', 'merged'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
  "CREATE TABLE IF NOT EXISTS \"EmployeeIdentities\" (\"id\"  BIGSERIAL , \"employeeId\" VARCHAR(255) NOT NULL UNIQUE, \"state\" \"public\".\"enum_EmployeeIdentities_state\" NOT NULL DEFAULT 'active', \"userId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"mergedIntoUserId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"disabledAt\" TIMESTAMP WITH TIME ZONE, \"disabledBy\" INTEGER, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"employee_identity_employee_id_unique_idx\" ON \"EmployeeIdentities\" (\"employeeId\")",
  "CREATE INDEX IF NOT EXISTS \"employee_identity_user_id_idx\" ON \"EmployeeIdentities\" (\"userId\")",
  "CREATE TABLE IF NOT EXISTS \"AuditLogs\" (\"id\"  SERIAL , \"action\" VARCHAR(255) NOT NULL , \"userId\" INTEGER , \"username\" VARCHAR(255) , \"ipAddress\" VARCHAR(255) , \"userAgent\" VARCHAR(255) , \"details\" TEXT , \"success\" BOOLEAN DEFAULT true , \"resource\" VARCHAR(255) , \"resourceId\" INTEGER , \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"AuditLogs\".\"action\" IS 'Action type: login_success, login_failure, password_change, account_created, config_change, etc.'; COMMENT ON COLUMN \"AuditLogs\".\"userId\" IS 'User who performed the action (null for anonymous/login failures)'; COMMENT ON COLUMN \"AuditLogs\".\"username\" IS 'Username (captured for login attempts by anonymous users)'; COMMENT ON COLUMN \"AuditLogs\".\"ipAddress\" IS 'IP address of the requester'; COMMENT ON COLUMN \"AuditLogs\".\"userAgent\" IS 'User agent string'; COMMENT ON COLUMN \"AuditLogs\".\"details\" IS 'Additional details in JSON format'; COMMENT ON COLUMN \"AuditLogs\".\"success\" IS 'Whether the action was successful'; COMMENT ON COLUMN \"AuditLogs\".\"resource\" IS 'Resource type affected: user, account, email, config, etc.'; COMMENT ON COLUMN \"AuditLogs\".\"resourceId\" IS 'ID of the affected resource';",
  "CREATE INDEX IF NOT EXISTS \"audit_logs_action\" ON \"AuditLogs\" (\"action\")",
  "CREATE INDEX IF NOT EXISTS \"audit_logs_user_id\" ON \"AuditLogs\" (\"userId\")",
  "CREATE INDEX IF NOT EXISTS \"audit_logs_created_at\" ON \"AuditLogs\" (\"createdAt\")",
  "CREATE INDEX IF NOT EXISTS \"audit_logs_ip_address\" ON \"AuditLogs\" (\"ipAddress\")",
  "CREATE TABLE IF NOT EXISTS \"PersonnelGroups\" (\"id\"  BIGSERIAL , \"key\" VARCHAR(80) NOT NULL UNIQUE, \"name\" VARCHAR(120) NOT NULL, \"description\" TEXT, \"kind\" VARCHAR(32) NOT NULL, \"isSystem\" BOOLEAN NOT NULL DEFAULT false, \"isActive\" BOOLEAN NOT NULL DEFAULT true, \"version\" INTEGER NOT NULL DEFAULT 1, \"createdBy\" INTEGER, \"updatedBy\" INTEGER, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_groups_key_unique\" ON \"PersonnelGroups\" (\"key\")",
  "CREATE INDEX IF NOT EXISTS \"personnel_groups_kind_active_idx\" ON \"PersonnelGroups\" (\"kind\", \"isActive\")",
  "CREATE TABLE IF NOT EXISTS \"PersonnelGroupPermissions\" (\"id\"  BIGSERIAL , \"groupId\" BIGINT NOT NULL REFERENCES \"PersonnelGroups\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"permissionKey\" VARCHAR(120) NOT NULL, \"tier\" VARCHAR(24) NOT NULL, \"createdBy\" INTEGER, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_group_permissions_unique\" ON \"PersonnelGroupPermissions\" (\"groupId\", \"permissionKey\", \"tier\")",
  "CREATE INDEX IF NOT EXISTS \"personnel_group_permissions_group_tier_idx\" ON \"PersonnelGroupPermissions\" (\"groupId\", \"tier\")",
  "CREATE TABLE IF NOT EXISTS \"PersonnelGroupMemberships\" (\"userId\" INTEGER  REFERENCES \"Users\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"groupId\" BIGINT NOT NULL REFERENCES \"PersonnelGroups\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"position\" VARCHAR(16), \"allowEmailAssignment\" BOOLEAN NOT NULL DEFAULT false, \"createdBy\" INTEGER, \"updatedBy\" INTEGER, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"userId\"));",
  "CREATE INDEX IF NOT EXISTS \"personnel_group_memberships_group_idx\" ON \"PersonnelGroupMemberships\" (\"groupId\")",
  "CREATE TABLE IF NOT EXISTS \"PersonnelAdditionalGroupAccesses\" (\"id\"  BIGSERIAL , \"userId\" INTEGER NOT NULL REFERENCES \"Users\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"groupId\" BIGINT NOT NULL REFERENCES \"PersonnelGroups\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"accessType\" VARCHAR(32) NOT NULL DEFAULT 'support_base', \"isActive\" BOOLEAN NOT NULL DEFAULT true, \"grantedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"revokedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"grantedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"revokedAt\" TIMESTAMP WITH TIME ZONE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_additional_group_access_unique\" ON \"PersonnelAdditionalGroupAccesses\" (\"userId\", \"groupId\", \"accessType\")",
  "CREATE INDEX IF NOT EXISTS \"personnel_additional_group_access_user_active_idx\" ON \"PersonnelAdditionalGroupAccesses\" (\"userId\", \"isActive\")",
  "CREATE INDEX IF NOT EXISTS \"personnel_additional_group_access_group_active_idx\" ON \"PersonnelAdditionalGroupAccesses\" (\"groupId\", \"isActive\")",
  "CREATE TABLE IF NOT EXISTS \"PersonnelPermissionOverrides\" (\"id\"  BIGSERIAL , \"userId\" INTEGER NOT NULL REFERENCES \"Users\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"permissionKey\" VARCHAR(96) NOT NULL, \"effect\" VARCHAR(8) NOT NULL, \"createdBy\" INTEGER, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_permission_overrides_user_key_unique\" ON \"PersonnelPermissionOverrides\" (\"userId\", \"permissionKey\")",
  "CREATE TABLE IF NOT EXISTS \"PersonnelAuthorizationMutations\" (\"id\"  BIGSERIAL , \"transactionId\" TEXT NOT NULL UNIQUE, \"previousRevision\" BIGINT NOT NULL, \"revision\" BIGINT NOT NULL, \"auditLogId\" INTEGER NOT NULL REFERENCES \"AuditLogs\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"actorUserId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"action\" VARCHAR(120) NOT NULL, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_authorization_mutation_xact_unique_idx\" ON \"PersonnelAuthorizationMutations\" (\"transactionId\")",
  "CREATE INDEX IF NOT EXISTS \"personnel_authorization_mutation_revision_idx\" ON \"PersonnelAuthorizationMutations\" (\"revision\")",
  "CREATE TABLE IF NOT EXISTS \"PersonnelAuthorizationControl\" (\"id\" INTEGER DEFAULT 1 , \"defaultCustomerServiceGroupId\" BIGINT NOT NULL REFERENCES \"PersonnelGroups\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"revision\" BIGINT NOT NULL DEFAULT 0, \"lastMutationId\" BIGINT NOT NULL REFERENCES \"PersonnelAuthorizationMutations\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"updatedBy\" INTEGER, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE TABLE IF NOT EXISTS \"MailAccounts\" (\"id\"  SERIAL , \"email\" VARCHAR(255) NOT NULL, \"imapHost\" VARCHAR(255), \"imapPort\" INTEGER NOT NULL DEFAULT 993, \"smtpHost\" VARCHAR(255), \"smtpPort\" INTEGER NOT NULL DEFAULT 465, \"username\" VARCHAR(255), \"externalCode\" VARCHAR(32) , \"aiReplySignatureName\" VARCHAR(120) , \"password\" VARCHAR(255), \"isActive\" BOOLEAN DEFAULT true, \"folders\" TEXT, \"removedAt\" TIMESTAMP WITH TIME ZONE , \"removedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"MailAccounts\".\"externalCode\" IS '外部 API 业务线代码（如 SUPPORT / SALES）'; COMMENT ON COLUMN \"MailAccounts\".\"aiReplySignatureName\" IS 'AI 智能润色使用的完整落款；空值沿用邮箱域名自动生成'; COMMENT ON COLUMN \"MailAccounts\".\"removedAt\" IS '解除邮箱接入的时间；非空时仅保留历史身份';",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"mail_account_email_unique_idx\" ON \"MailAccounts\" (\"email\")",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"mail_account_external_code_unique_idx\" ON \"MailAccounts\" (\"externalCode\")",
  "CREATE INDEX IF NOT EXISTS \"mail_account_operational_active_idx\" ON \"MailAccounts\" (\"isActive\", \"id\") WHERE \"removedAt\" IS NULL",
  "CREATE TABLE IF NOT EXISTS \"EmailCategories\" (\"id\"  SERIAL , \"name\" VARCHAR(100) NOT NULL, \"displayName\" VARCHAR(100) NOT NULL, \"color\" VARCHAR(20), \"icon\" VARCHAR(50), \"sortOrder\" INTEGER DEFAULT 0, \"isActive\" BOOLEAN DEFAULT true, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"email_category_name_unique_idx\" ON \"EmailCategories\" (\"name\")",
  "DO $$ BEGIN CREATE TYPE \"public\".\"enum_Emails_status\" AS ENUM('pending', 'assigned', 'resolved'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
  "DO $$ BEGIN CREATE TYPE \"public\".\"enum_Emails_handlingStatus\" AS ENUM('replied_closed', 'replied_followup', 'pending_verification', 'on_hold'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
  "DO $$ BEGIN CREATE TYPE \"public\".\"enum_Emails_direction\" AS ENUM('incoming', 'outgoing'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
  "CREATE TABLE IF NOT EXISTS \"Emails\" (\"id\"  SERIAL , \"messageId\" TEXT NOT NULL, \"rfcInReplyTo\" TEXT , \"rfcReferences\" TEXT , \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"folder\" VARCHAR(255) NOT NULL DEFAULT 'INBOX', \"from\" TEXT NOT NULL, \"fromName\" TEXT, \"to\" TEXT NOT NULL, \"cc\" TEXT, \"bcc\" TEXT, \"recipientInfoIncomplete\" BOOLEAN NOT NULL DEFAULT false , \"recipientInfoReason\" VARCHAR(255) , \"subject\" TEXT NOT NULL, \"body\" TEXT, \"htmlBody\" TEXT, \"preview\" TEXT, \"receivedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"isRead\" BOOLEAN DEFAULT false, \"hasAttachment\" BOOLEAN DEFAULT false, \"attachments\" TEXT, \"status\" \"public\".\"enum_Emails_status\" DEFAULT 'pending', \"category\" VARCHAR(100), \"handlingStatus\" \"public\".\"enum_Emails_handlingStatus\", \"isReplied\" BOOLEAN DEFAULT false, \"isForwarded\" BOOLEAN DEFAULT false , \"assignedTo\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"replyTo\" INTEGER, \"sentBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"sentAt\" TIMESTAMP WITH TIME ZONE, \"direction\" \"public\".\"enum_Emails_direction\" DEFAULT 'incoming', \"imapUid\" INTEGER, \"notes\" TEXT, \"spamAnalyzed\" BOOLEAN DEFAULT false , \"spamAnalysisResult\" JSONB , \"spamFailureCount\" INTEGER NOT NULL DEFAULT 0 , \"spamRetryAfter\" TIMESTAMP WITH TIME ZONE , \"disputeInfo\" JSONB , \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"Emails\".\"rfcInReplyTo\" IS 'RFC In-Reply-To header，用于邮件会话串联'; COMMENT ON COLUMN \"Emails\".\"rfcReferences\" IS 'RFC References header，用于邮件会话串联'; COMMENT ON COLUMN \"Emails\".\"recipientInfoIncomplete\" IS '发件箱副本是否缺少完整收件人信息'; COMMENT ON COLUMN \"Emails\".\"recipientInfoReason\" IS '收件人信息不完整原因标记'; COMMENT ON COLUMN \"Emails\".\"isForwarded\" IS '是否已转发'; COMMENT ON COLUMN \"Emails\".\"spamAnalyzed\" IS '是否已进行AI垃圾邮件分析'; COMMENT ON COLUMN \"Emails\".\"spamAnalysisResult\" IS 'AI分析结果 {isLegitimate, confidence, reason, analyzedAt, restoreReview?}'; COMMENT ON COLUMN \"Emails\".\"spamFailureCount\" IS '连续分析失败次数；分析成功时清零'; COMMENT ON COLUMN \"Emails\".\"spamRetryAfter\" IS '连续失败达阈值后的重试时间下限'; COMMENT ON COLUMN \"Emails\".\"disputeInfo\" IS '争议退款信息 { hasDispute, totalAmount, orderCount, latestDisputeAt, orders, checkedAt }';",
  "CREATE INDEX IF NOT EXISTS \"email_account_id_idx\" ON \"Emails\" (\"accountId\")",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"email_message_id_unique_idx\" ON \"Emails\" (\"messageId\")",
  "CREATE INDEX IF NOT EXISTS \"email_rfc_in_reply_to_idx\" ON \"Emails\" (\"rfcInReplyTo\")",
  "CREATE INDEX IF NOT EXISTS \"email_reply_to_idx\" ON \"Emails\" (\"replyTo\")",
  "CREATE INDEX IF NOT EXISTS \"email_rfc_references_trgm_idx\" ON \"Emails\" USING gin (\"rfcReferences\" gin_trgm_ops)",
  "CREATE INDEX IF NOT EXISTS \"email_received_at_idx\" ON \"Emails\" (\"receivedAt\")",
  "CREATE INDEX IF NOT EXISTS \"email_status_idx\" ON \"Emails\" (\"status\")",
  "CREATE INDEX IF NOT EXISTS \"email_is_read_idx\" ON \"Emails\" (\"isRead\")",
  "CREATE INDEX IF NOT EXISTS \"email_assigned_to_idx\" ON \"Emails\" (\"assignedTo\")",
  "CREATE INDEX IF NOT EXISTS \"email_folder_idx\" ON \"Emails\" (\"folder\")",
  "CREATE INDEX IF NOT EXISTS \"email_account_folder_idx\" ON \"Emails\" (\"accountId\", \"folder\")",
  "CREATE INDEX IF NOT EXISTS \"email_status_assigned_idx\" ON \"Emails\" (\"status\", \"assignedTo\")",
  "CREATE INDEX IF NOT EXISTS \"email_account_lower_from_received_idx\" ON \"Emails\" (\"accountId\", lower(\"from\"), \"receivedAt\" DESC) WHERE \"direction\" = 'incoming'",
  "CREATE INDEX IF NOT EXISTS \"email_account_norm_from_received_idx\" ON \"Emails\" (\"accountId\", lower(btrim(regexp_replace(\"from\", '^.*<([^>]+)>.*$', '\\1'))), \"receivedAt\" DESC) WHERE \"direction\" = 'incoming'",
  "CREATE INDEX IF NOT EXISTS \"email_account_folder_received_idx\" ON \"Emails\" (\"accountId\", \"folder\", \"receivedAt\" DESC)",
  "CREATE INDEX IF NOT EXISTS \"email_assigned_replied_received_idx\" ON \"Emails\" (\"assignedTo\", \"isReplied\", \"receivedAt\" DESC)",
  "CREATE INDEX IF NOT EXISTS \"email_account_spam_pending_idx\" ON \"Emails\" (\"accountId\", \"receivedAt\" DESC) WHERE \"spamAnalyzed\" IS DISTINCT FROM true",
  "CREATE INDEX IF NOT EXISTS \"email_outgoing_replied_subject_idx\" ON \"Emails\" (\"accountId\", \"subject\") WHERE \"direction\" = 'outgoing' AND \"isReplied\" = true",
  "CREATE INDEX IF NOT EXISTS \"email_empty_body_backfill_idx\" ON \"Emails\" (\"accountId\", \"receivedAt\" DESC) WHERE (\"body\" IS NULL OR \"body\" = '') AND (\"htmlBody\" IS NULL OR \"htmlBody\" = '')",
  "CREATE TABLE IF NOT EXISTS \"EmailInlineImageRefs\" (\"refId\" UUID , \"emailId\" INTEGER NOT NULL REFERENCES \"Emails\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"storageVersion\" SMALLINT NOT NULL DEFAULT 1, \"sha256\" CHAR(64) NOT NULL, \"mimeType\" VARCHAR(32) NOT NULL, \"ext\" VARCHAR(8) NOT NULL, \"sizeBytes\" INTEGER NOT NULL, \"width\" INTEGER, \"height\" INTEGER, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"refId\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"email_inline_image_refs_email_sha_unique\" ON \"EmailInlineImageRefs\" (\"emailId\", \"sha256\")",
  "CREATE INDEX IF NOT EXISTS \"email_inline_image_refs_sha256_idx\" ON \"EmailInlineImageRefs\" (\"sha256\")",
  "CREATE TABLE IF NOT EXISTS \"UploadedMediaRecords\" (\"storedName\" VARCHAR(255) , \"uploadedByUserId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"kind\" VARCHAR(16) NOT NULL, \"sha256\" CHAR(64), \"mimeType\" VARCHAR(120), \"sizeBytes\" INTEGER NOT NULL, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"storedName\"));",
  "CREATE INDEX IF NOT EXISTS \"uploaded_media_records_user_created_idx\" ON \"UploadedMediaRecords\" (\"uploadedByUserId\", \"createdAt\")",
  "CREATE TABLE IF NOT EXISTS \"OutboundSendAttempts\" (\"id\" UUID , \"idempotencyKey\" UUID NOT NULL, \"operationType\" VARCHAR(32) NOT NULL, \"actorUserId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"sourceEmailId\" INTEGER REFERENCES \"Emails\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"requestFingerprint\" VARCHAR(64) NOT NULL, \"sendMetadata\" JSONB , \"wireMessageId\" TEXT NOT NULL, \"status\" VARCHAR(32) NOT NULL DEFAULT 'sending', \"outgoingEmailId\" INTEGER REFERENCES \"Emails\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"attemptCount\" INTEGER NOT NULL DEFAULT 1, \"smtpAcceptedAt\" TIMESTAMP WITH TIME ZONE, \"resolvedAt\" TIMESTAMP WITH TIME ZONE, \"lastErrorCode\" VARCHAR(80), \"resolutionSource\" VARCHAR(80), \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"OutboundSendAttempts\".\"sendMetadata\" IS 'Recovery-only sender/recipient/subject identity; excludes body and attachment content';",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"outbound_send_attempt_idempotency_key_unique_idx\" ON \"OutboundSendAttempts\" (\"idempotencyKey\")",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"outbound_send_attempt_wire_message_id_unique_idx\" ON \"OutboundSendAttempts\" (\"wireMessageId\")",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"outbound_send_attempt_outgoing_email_id_unique_idx\" ON \"OutboundSendAttempts\" (\"outgoingEmailId\")",
  "CREATE INDEX IF NOT EXISTS \"outbound_send_attempt_source_email_id_idx\" ON \"OutboundSendAttempts\" (\"sourceEmailId\")",
  "CREATE INDEX IF NOT EXISTS \"outbound_send_attempt_status_updated_at_idx\" ON \"OutboundSendAttempts\" (\"status\", \"updatedAt\")",
  "CREATE INDEX IF NOT EXISTS \"outbound_send_attempt_account_created_at_idx\" ON \"OutboundSendAttempts\" (\"accountId\", \"createdAt\")",
  "CREATE TABLE IF NOT EXISTS \"EmailImapUidClaims\" (\"id\"  BIGSERIAL , \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"folder\" VARCHAR(255) NOT NULL, \"mailboxFingerprint\" VARCHAR(128), \"uidValidity\" BIGINT, \"uidValidityKnown\" BOOLEAN NOT NULL DEFAULT false, \"imapUid\" BIGINT NOT NULL, \"emailId\" INTEGER REFERENCES \"Emails\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"email_imap_uid_claim_known_unique_idx\" ON \"EmailImapUidClaims\" (\"accountId\", \"folder\", \"mailboxFingerprint\", \"uidValidity\", \"imapUid\") WHERE \"uidValidityKnown\" = true",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"email_imap_uid_claim_unknown_unique_idx\" ON \"EmailImapUidClaims\" (\"accountId\", \"folder\", \"imapUid\") WHERE \"uidValidityKnown\" = false",
  "CREATE INDEX IF NOT EXISTS \"email_imap_uid_claim_email_id_idx\" ON \"EmailImapUidClaims\" (\"emailId\")",
  "CREATE INDEX IF NOT EXISTS \"email_imap_uid_claim_account_folder_idx\" ON \"EmailImapUidClaims\" (\"accountId\", \"folder\")",
  "CREATE TABLE IF NOT EXISTS \"SenderNotes\" (\"id\"  BIGSERIAL , \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"senderEmail\" VARCHAR(320) NOT NULL, \"normalizedSenderEmail\" VARCHAR(320) NOT NULL, \"note\" TEXT NOT NULL DEFAULT '', \"source\" VARCHAR(50) NOT NULL DEFAULT 'manual', \"sourceEmailId\" INTEGER REFERENCES \"Emails\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"createdBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"updatedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"metadata\" JSONB NOT NULL DEFAULT '{}', \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"sender_note_account_normalized_sender_unique_idx\" ON \"SenderNotes\" (\"accountId\", \"normalizedSenderEmail\")",
  "CREATE INDEX IF NOT EXISTS \"sender_note_account_updated_idx\" ON \"SenderNotes\" (\"accountId\", \"updatedAt\")",
  "CREATE INDEX IF NOT EXISTS \"sender_note_source_email_id_idx\" ON \"SenderNotes\" (\"sourceEmailId\")",
  "CREATE TABLE IF NOT EXISTS \"EmailTickets\" (\"id\"  SERIAL , \"emailId\" INTEGER NOT NULL REFERENCES \"Emails\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"category\" VARCHAR(100), \"priority\" VARCHAR(20) DEFAULT 'normal', \"assignedTo\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"status\" VARCHAR(50) DEFAULT 'open', \"receivedAt\" TIMESTAMP WITH TIME ZONE, \"assignedAt\" TIMESTAMP WITH TIME ZONE, \"resolvedAt\" TIMESTAMP WITH TIME ZONE, \"closedAt\" TIMESTAMP WITH TIME ZONE, \"responseTime\" INTEGER, \"resolutionTime\" INTEGER, \"notes\" TEXT, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_received_at_idx\" ON \"EmailTickets\" (\"receivedAt\" DESC)",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_status_received_idx\" ON \"EmailTickets\" (\"status\", \"receivedAt\" DESC)",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_assigned_at_idx\" ON \"EmailTickets\" (\"assignedAt\")",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_resolved_at_idx\" ON \"EmailTickets\" (\"resolvedAt\") WHERE \"resolutionTime\" IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS \"EmailTicketAssignments\" (\"id\"  SERIAL , \"ticketId\" INTEGER NOT NULL REFERENCES \"EmailTickets\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"assigneeId\" INTEGER NOT NULL REFERENCES \"Users\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"assignedByUserId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"assignedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_assignment_ticket_assigned_idx\" ON \"EmailTicketAssignments\" (\"ticketId\", \"assignedAt\")",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_assignment_assignee_assigned_idx\" ON \"EmailTicketAssignments\" (\"assigneeId\", \"assignedAt\")",
  "CREATE TABLE IF NOT EXISTS \"EmailProcessingEvents\" (\"id\"  SERIAL , \"emailId\" INTEGER NOT NULL REFERENCES \"Emails\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"ticketId\" INTEGER REFERENCES \"EmailTickets\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"actorUserId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"eventType\" VARCHAR(50) NOT NULL, \"eventAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"metadata\" JSONB, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE INDEX IF NOT EXISTS \"email_processing_events_email_event_at_idx\" ON \"EmailProcessingEvents\" (\"emailId\", \"eventAt\")",
  "CREATE INDEX IF NOT EXISTS \"email_processing_events_ticket_event_at_idx\" ON \"EmailProcessingEvents\" (\"ticketId\", \"eventAt\")",
  "CREATE INDEX IF NOT EXISTS \"email_processing_events_actor_event_at_idx\" ON \"EmailProcessingEvents\" (\"actorUserId\", \"eventAt\")",
  "CREATE INDEX IF NOT EXISTS \"email_processing_events_type_event_at_idx\" ON \"EmailProcessingEvents\" (\"eventType\", \"eventAt\")",
  "CREATE INDEX IF NOT EXISTS \"email_processing_event_at_ticket_idx\" ON \"EmailProcessingEvents\" (\"eventAt\", \"ticketId\") WHERE \"ticketId\" IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS \"TranslationCaches\" (\"id\"  SERIAL , \"cacheKey\" VARCHAR(255) NOT NULL, \"emailId\" INTEGER REFERENCES \"Emails\" (\"id\"), \"providerId\" VARCHAR(100), \"model\" VARCHAR(100), \"targetLanguage\" VARCHAR(20) NOT NULL DEFAULT 'zh-CN', \"sourceHash\" VARCHAR(64) NOT NULL, \"isStructured\" BOOLEAN NOT NULL DEFAULT true, \"translation\" TEXT NOT NULL, \"expiresAt\" TIMESTAMP WITH TIME ZONE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"translation_cache_key_unique_idx\" ON \"TranslationCaches\" (\"cacheKey\")",
  "CREATE INDEX IF NOT EXISTS \"translation_cache_email_id_idx\" ON \"TranslationCaches\" (\"emailId\")",
  "CREATE INDEX IF NOT EXISTS \"translation_cache_source_hash_idx\" ON \"TranslationCaches\" (\"sourceHash\")",
  "CREATE INDEX IF NOT EXISTS \"translation_cache_expires_at_idx\" ON \"TranslationCaches\" (\"expiresAt\")",
  "CREATE TABLE IF NOT EXISTS \"TranslationJobs\" (\"id\"  SERIAL , \"emailId\" INTEGER NOT NULL REFERENCES \"Emails\" (\"id\"), \"type\" VARCHAR(20) NOT NULL DEFAULT 'body', \"status\" VARCHAR(20) NOT NULL DEFAULT 'queued', \"force\" BOOLEAN DEFAULT false, \"usedFallback\" BOOLEAN DEFAULT false , \"simple\" BOOLEAN DEFAULT false, \"executionGeneration\" INTEGER NOT NULL DEFAULT 0, \"leaseExpiresAt\" TIMESTAMP WITH TIME ZONE, \"attempts\" INTEGER DEFAULT 0, \"maxAttempts\" INTEGER DEFAULT 5, \"nextRunAt\" TIMESTAMP WITH TIME ZONE, \"startedAt\" TIMESTAMP WITH TIME ZONE, \"finishedAt\" TIMESTAMP WITH TIME ZONE, \"error\" TEXT, \"providerId\" VARCHAR(100), \"model\" VARCHAR(100), \"targetLanguage\" VARCHAR(20), \"sourceHash\" VARCHAR(64), \"isStructured\" BOOLEAN, \"sourceText\" TEXT, \"translation\" TEXT, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"TranslationJobs\".\"usedFallback\" IS '是否使用了备用服务商完成翻译';",
  "CREATE INDEX IF NOT EXISTS \"translation_job_email_id_idx\" ON \"TranslationJobs\" (\"emailId\")",
  "CREATE INDEX IF NOT EXISTS \"translation_job_status_idx\" ON \"TranslationJobs\" (\"status\")",
  "CREATE INDEX IF NOT EXISTS \"translation_job_next_run_at_idx\" ON \"TranslationJobs\" (\"nextRunAt\")",
  "CREATE INDEX IF NOT EXISTS \"translation_job_type_idx\" ON \"TranslationJobs\" (\"type\")",
  "CREATE INDEX IF NOT EXISTS \"translation_job_active_queue_idx\" ON \"TranslationJobs\" (\"force\" DESC, \"nextRunAt\" ASC NULLS FIRST, \"updatedAt\" ASC, \"id\" ASC) WHERE \"status\" IN ('queued', 'retrying')",
  "CREATE INDEX IF NOT EXISTS \"translation_job_email_type_updated_idx\" ON \"TranslationJobs\" (\"emailId\", \"type\", \"updatedAt\" DESC)",
  "CREATE TABLE IF NOT EXISTS \"ThreadSummaryCaches\" (\"id\"  SERIAL , \"cacheKey\" VARCHAR(255) NOT NULL, \"seedEmailId\" INTEGER REFERENCES \"Emails\" (\"id\"), \"threadHash\" VARCHAR(64) NOT NULL, \"summaryVersion\" VARCHAR(32) NOT NULL, \"providerId\" VARCHAR(100), \"model\" VARCHAR(100), \"summaryJson\" TEXT NOT NULL, \"expiresAt\" TIMESTAMP WITH TIME ZONE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"thread_summary_cache_key_unique_idx\" ON \"ThreadSummaryCaches\" (\"cacheKey\")",
  "CREATE INDEX IF NOT EXISTS \"thread_summary_seed_email_id_idx\" ON \"ThreadSummaryCaches\" (\"seedEmailId\")",
  "CREATE INDEX IF NOT EXISTS \"thread_summary_thread_hash_idx\" ON \"ThreadSummaryCaches\" (\"threadHash\")",
  "CREATE INDEX IF NOT EXISTS \"thread_summary_expires_at_idx\" ON \"ThreadSummaryCaches\" (\"expiresAt\")",
  "CREATE TABLE IF NOT EXISTS \"ReplyFaqs\" (\"id\"  BIGSERIAL , \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"category\" VARCHAR(100), \"title\" VARCHAR(200) NOT NULL, \"body\" TEXT NOT NULL, \"bodyZh\" TEXT, \"keywords\" JSONB NOT NULL DEFAULT '[]', \"sortOrder\" INTEGER NOT NULL DEFAULT 0, \"enabled\" BOOLEAN NOT NULL DEFAULT true, \"createdBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"updatedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"metadata\" JSONB NOT NULL DEFAULT '{}', \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE INDEX IF NOT EXISTS \"reply_faq_account_enabled_sort_idx\" ON \"ReplyFaqs\" (\"accountId\", \"enabled\", \"sortOrder\")",
  "CREATE INDEX IF NOT EXISTS \"reply_faq_account_category_idx\" ON \"ReplyFaqs\" (\"accountId\", \"category\")",
  "CREATE INDEX IF NOT EXISTS \"reply_faq_account_updated_idx\" ON \"ReplyFaqs\" (\"accountId\", \"updatedAt\")",
  "CREATE TABLE IF NOT EXISTS \"ReplyFaqRevisions\" (\"id\"  BIGSERIAL , \"faqId\" BIGINT NOT NULL REFERENCES \"ReplyFaqs\" (\"id\") ON DELETE CASCADE ON UPDATE CASCADE, \"revision\" INTEGER NOT NULL, \"snapshot\" JSONB NOT NULL DEFAULT '{}', \"changeType\" VARCHAR(30) NOT NULL, \"changeSummary\" TEXT, \"createdBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"reply_faq_revision_unique_idx\" ON \"ReplyFaqRevisions\" (\"faqId\", \"revision\")",
  "CREATE INDEX IF NOT EXISTS \"reply_faq_revision_created_idx\" ON \"ReplyFaqRevisions\" (\"faqId\", \"createdAt\")",
  "CREATE TABLE IF NOT EXISTS \"ExternalApiKeys\" (\"id\"  SERIAL , \"name\" VARCHAR(100) NOT NULL , \"keyHash\" VARCHAR(64) NOT NULL , \"keyPrefix\" VARCHAR(12) NOT NULL , \"accountId\" INTEGER REFERENCES \"MailAccounts\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE , \"isActive\" BOOLEAN DEFAULT true , \"lastUsedAt\" TIMESTAMP WITH TIME ZONE , \"usageCount\" INTEGER DEFAULT 0 , \"createdBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE , \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"ExternalApiKeys\".\"name\" IS '密钥名称（如：外部合作方）'; COMMENT ON COLUMN \"ExternalApiKeys\".\"keyHash\" IS 'API Key 的 SHA-256 哈希值'; COMMENT ON COLUMN \"ExternalApiKeys\".\"keyPrefix\" IS '密钥前缀（用于展示识别）'; COMMENT ON COLUMN \"ExternalApiKeys\".\"accountId\" IS 'API Key 绑定的业务线账号 ID'; COMMENT ON COLUMN \"ExternalApiKeys\".\"isActive\" IS '是否启用'; COMMENT ON COLUMN \"ExternalApiKeys\".\"lastUsedAt\" IS '最后使用时间'; COMMENT ON COLUMN \"ExternalApiKeys\".\"usageCount\" IS '调用次数'; COMMENT ON COLUMN \"ExternalApiKeys\".\"createdBy\" IS '创建者用户ID';",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"external_api_key_hash_unique_idx\" ON \"ExternalApiKeys\" (\"keyHash\")",
  "CREATE INDEX IF NOT EXISTS \"external_api_key_active_idx\" ON \"ExternalApiKeys\" (\"isActive\")",
  "CREATE INDEX IF NOT EXISTS \"external_api_key_account_id_idx\" ON \"ExternalApiKeys\" (\"accountId\")",
  "CREATE TABLE IF NOT EXISTS \"ExternalApiLogs\" (\"id\"  SERIAL , \"apiKeyId\" INTEGER REFERENCES \"ExternalApiKeys\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE , \"endpoint\" VARCHAR(100) NOT NULL , \"queryEmail\" VARCHAR(255) , \"accountId\" INTEGER REFERENCES \"MailAccounts\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE , \"resultFound\" BOOLEAN , \"resultCount\" INTEGER , \"ipAddress\" VARCHAR(50) , \"success\" BOOLEAN NOT NULL DEFAULT true , \"errorMessage\" VARCHAR(255) , \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"ExternalApiLogs\".\"apiKeyId\" IS '使用的 API Key ID（如果验证失败则为 null）'; COMMENT ON COLUMN \"ExternalApiLogs\".\"endpoint\" IS '调用的端点'; COMMENT ON COLUMN \"ExternalApiLogs\".\"queryEmail\" IS '查询的邮箱地址'; COMMENT ON COLUMN \"ExternalApiLogs\".\"accountId\" IS '本次查询对应的业务线账号 ID'; COMMENT ON COLUMN \"ExternalApiLogs\".\"resultFound\" IS '是否找到记录'; COMMENT ON COLUMN \"ExternalApiLogs\".\"resultCount\" IS '找到的记录数'; COMMENT ON COLUMN \"ExternalApiLogs\".\"ipAddress\" IS '调用者 IP 地址'; COMMENT ON COLUMN \"ExternalApiLogs\".\"success\" IS '调用是否成功'; COMMENT ON COLUMN \"ExternalApiLogs\".\"errorMessage\" IS '错误信息';",
  "CREATE INDEX IF NOT EXISTS \"external_api_log_key_id_idx\" ON \"ExternalApiLogs\" (\"apiKeyId\")",
  "CREATE INDEX IF NOT EXISTS \"external_api_log_account_id_idx\" ON \"ExternalApiLogs\" (\"accountId\")",
  "CREATE INDEX IF NOT EXISTS \"external_api_log_created_at_idx\" ON \"ExternalApiLogs\" (\"createdAt\")",
  "CREATE INDEX IF NOT EXISTS \"external_api_log_query_email_idx\" ON \"ExternalApiLogs\" (\"queryEmail\")",
  "CREATE TABLE IF NOT EXISTS \"QualityReviewBatches\" (\"id\"  BIGSERIAL , \"source\" VARCHAR(50) NOT NULL, \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"createdBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"filters\" JSONB NOT NULL DEFAULT '{}', \"candidateCount\" INTEGER NOT NULL DEFAULT 0, \"createdCount\" INTEGER NOT NULL DEFAULT 0, \"updatedCount\" INTEGER NOT NULL DEFAULT 0, \"skippedDuplicateCount\" INTEGER NOT NULL DEFAULT 0, \"cooldownSkippedCount\" INTEGER NOT NULL DEFAULT 0, \"outcomeSummary\" JSONB NOT NULL DEFAULT '{}', \"status\" VARCHAR(20) NOT NULL DEFAULT 'completed', \"error\" TEXT, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE INDEX IF NOT EXISTS \"quality_review_batch_account_source_idx\" ON \"QualityReviewBatches\" (\"accountId\", \"source\", \"createdAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_batch_created_by_idx\" ON \"QualityReviewBatches\" (\"createdBy\", \"createdAt\")",
  "CREATE TABLE IF NOT EXISTS \"QualityReviewCases\" (\"id\"  BIGSERIAL , \"source\" VARCHAR(50) NOT NULL, \"batchId\" BIGINT REFERENCES \"QualityReviewBatches\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"externalApiLogId\" INTEGER, \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"targetType\" VARCHAR(20) NOT NULL DEFAULT 'email', \"targetEmailId\" INTEGER NOT NULL REFERENCES \"Emails\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"targetTicketId\" INTEGER REFERENCES \"EmailTickets\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"queryEmail\" VARCHAR(320), \"contextEmailIds\" JSONB NOT NULL DEFAULT '[]', \"contextEmailCount\" INTEGER NOT NULL DEFAULT 0, \"latestMatchedEmailAt\" TIMESTAMP WITH TIME ZONE, \"firstMatchedEmailAt\" TIMESTAMP WITH TIME ZONE, \"status\" VARCHAR(20) NOT NULL DEFAULT 'pending', \"priority\" VARCHAR(20) NOT NULL DEFAULT 'normal', \"reviewedHandlerId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"reviewedHandlerDepartmentSnapshot\" VARCHAR(30) NOT NULL DEFAULT 'unknown', \"assignedReviewerId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"assignedReviewerAt\" TIMESTAMP WITH TIME ZONE, \"category\" VARCHAR(100), \"reviewResult\" VARCHAR(50), \"legacyReviewResult\" VARCHAR(50), \"reviewNotes\" TEXT, \"reviewedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"reviewedAt\" TIMESTAMP WITH TIME ZONE, \"lastMatchedAt\" TIMESTAMP WITH TIME ZONE, \"sourceMetadata\" JSONB NOT NULL DEFAULT '{}', \"autoClaimedOnComplete\" BOOLEAN NOT NULL DEFAULT false, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_account_query_status_idx\" ON \"QualityReviewCases\" (\"accountId\", \"queryEmail\", \"status\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_target_status_idx\" ON \"QualityReviewCases\" (\"accountId\", \"targetEmailId\", \"targetTicketId\", \"status\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_status_updated_idx\" ON \"QualityReviewCases\" (\"status\", \"updatedAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_source_status_idx\" ON \"QualityReviewCases\" (\"source\", \"status\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_category_status_idx\" ON \"QualityReviewCases\" (\"category\", \"status\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_handler_status_idx\" ON \"QualityReviewCases\" (\"reviewedHandlerId\", \"status\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_assigned_reviewer_status_idx\" ON \"QualityReviewCases\" (\"assignedReviewerId\", \"status\", \"updatedAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_handler_department_created_idx\" ON \"QualityReviewCases\" (\"accountId\", \"reviewedHandlerDepartmentSnapshot\", \"createdAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_assigned_at_idx\" ON \"QualityReviewCases\" (\"accountId\", \"assignedReviewerId\", \"assignedReviewerAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_result_reviewed_at_idx\" ON \"QualityReviewCases\" (\"accountId\", \"reviewResult\", \"reviewedAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_handler_reviewed_at_idx\" ON \"QualityReviewCases\" (\"accountId\", \"reviewedHandlerId\", \"reviewedAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_status_created_idx\" ON \"QualityReviewCases\" (\"accountId\", \"status\", \"createdAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_reviewer_reviewed_at_idx\" ON \"QualityReviewCases\" (\"accountId\", \"assignedReviewerId\", \"reviewedAt\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_batch_idx\" ON \"QualityReviewCases\" (\"batchId\")",
  "CREATE INDEX IF NOT EXISTS \"quality_review_case_external_log_idx\" ON \"QualityReviewCases\" (\"externalApiLogId\")",
  "CREATE TABLE IF NOT EXISTS \"AnalyticsReports\" (\"id\"  SERIAL , \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"dateRangeStart\" DATE NOT NULL, \"dateRangeEnd\" DATE NOT NULL, \"reportData\" JSONB , \"snapshotMeta\" JSONB , \"analysis\" TEXT , \"editedAnalysis\" TEXT , \"shareToken\" VARCHAR(64) , \"shareExpiresAt\" TIMESTAMP WITH TIME ZONE , \"shareCreatedAt\" TIMESTAMP WITH TIME ZONE , \"shareCreatedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"shareRevokedAt\" TIMESTAMP WITH TIME ZONE , \"shareRevokedBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"model\" VARCHAR(100), \"createdBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"AnalyticsReports\".\"reportData\" IS '报表数据快照（KPI、分类统计、趋势等）'; COMMENT ON COLUMN \"AnalyticsReports\".\"snapshotMeta\" IS '报告快照元信息（生成时间、过滤条件、基线统计等）'; COMMENT ON COLUMN \"AnalyticsReports\".\"analysis\" IS 'AI生成的原始分析内容'; COMMENT ON COLUMN \"AnalyticsReports\".\"editedAnalysis\" IS '人工编辑后的分析内容'; COMMENT ON COLUMN \"AnalyticsReports\".\"shareToken\" IS '分享链接token'; COMMENT ON COLUMN \"AnalyticsReports\".\"shareExpiresAt\" IS '分享链接过期时间'; COMMENT ON COLUMN \"AnalyticsReports\".\"shareCreatedAt\" IS '分享链接创建时间'; COMMENT ON COLUMN \"AnalyticsReports\".\"shareRevokedAt\" IS '分享链接撤销时间';",
  "CREATE INDEX IF NOT EXISTS \"analytics_reports_account_id\" ON \"AnalyticsReports\" (\"accountId\")",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"analytics_report_share_token_unique_idx\" ON \"AnalyticsReports\" (\"shareToken\")",
  "CREATE INDEX IF NOT EXISTS \"analytics_reports_date_range_start_date_range_end\" ON \"AnalyticsReports\" (\"dateRangeStart\", \"dateRangeEnd\")",
  "CREATE TABLE IF NOT EXISTS \"AnalyticsAccountScopeGrants\" (\"id\"  BIGSERIAL , \"accountId\" INTEGER NOT NULL REFERENCES \"MailAccounts\" (\"id\") ON DELETE NO ACTION ON UPDATE CASCADE, \"groupId\" BIGINT REFERENCES \"PersonnelGroups\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"userId\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"createdBy\" INTEGER REFERENCES \"Users\" (\"id\") ON DELETE SET NULL ON UPDATE CASCADE, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\"));",
  "CREATE TABLE IF NOT EXISTS \"TokenUsageLogs\" (\"id\"  SERIAL , \"stage\" VARCHAR(64), \"usageSource\" VARCHAR(16), \"usedFallback\" BOOLEAN, \"durationMs\" INTEGER, \"queueWaitMs\" INTEGER, \"feature\" VARCHAR(50) NOT NULL , \"providerId\" VARCHAR(100) , \"model\" VARCHAR(100) , \"promptTokens\" INTEGER NOT NULL DEFAULT 0 , \"completionTokens\" INTEGER NOT NULL DEFAULT 0 , \"totalTokens\" INTEGER NOT NULL DEFAULT 0 , \"emailId\" INTEGER , \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL, \"updatedAt\" TIMESTAMP WITH TIME ZONE NOT NULL, PRIMARY KEY (\"id\")); COMMENT ON COLUMN \"TokenUsageLogs\".\"feature\" IS '功能场景：translation / spam_filter / analytics / chat / polish'; COMMENT ON COLUMN \"TokenUsageLogs\".\"providerId\" IS '服务商 ID'; COMMENT ON COLUMN \"TokenUsageLogs\".\"model\" IS '模型名'; COMMENT ON COLUMN \"TokenUsageLogs\".\"promptTokens\" IS 'prompt token 数'; COMMENT ON COLUMN \"TokenUsageLogs\".\"completionTokens\" IS 'completion token 数'; COMMENT ON COLUMN \"TokenUsageLogs\".\"totalTokens\" IS '总 token 数'; COMMENT ON COLUMN \"TokenUsageLogs\".\"emailId\" IS '关联邮件 ID（可选）';",
  "CREATE INDEX IF NOT EXISTS \"token_usage_log_created_at_idx\" ON \"TokenUsageLogs\" (\"createdAt\")",
  "CREATE INDEX IF NOT EXISTS \"token_usage_log_feature_idx\" ON \"TokenUsageLogs\" (\"feature\")",
  "CREATE INDEX IF NOT EXISTS \"token_usage_log_model_idx\" ON \"TokenUsageLogs\" (\"model\")",
  "CREATE INDEX IF NOT EXISTS \"token_usage_log_feature_created_idx\" ON \"TokenUsageLogs\" (\"feature\", \"createdAt\")",
  "CREATE INDEX IF NOT EXISTS \"token_usage_log_email_id_idx\" ON \"TokenUsageLogs\" (\"emailId\") WHERE \"emailId\" IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS \"PersonnelPermissionCatalog\" (\n    \"permissionKey\" VARCHAR(120) PRIMARY KEY,\n    \"allowedCustomerService\" BOOLEAN NOT NULL DEFAULT FALSE,\n    \"allowedSupport\" BOOLEAN NOT NULL DEFAULT FALSE,\n    \"allowedOperations\" BOOLEAN NOT NULL DEFAULT FALSE,\n    \"rootOnly\" BOOLEAN NOT NULL DEFAULT FALSE,\n    \"prerequisites\" JSONB NOT NULL DEFAULT '[]'::jsonb,\n    \"schemaVersion\" INTEGER NOT NULL DEFAULT 1,\n    \"createdAt\" TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n    \"updatedAt\" TIMESTAMPTZ NOT NULL DEFAULT NOW()\n  );",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_groups_system_support_unique_idx\" ON \"PersonnelGroups\" (\"kind\") WHERE \"isSystem\" IS TRUE AND \"kind\" = 'support';",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_groups_system_operations_unique_idx\" ON \"PersonnelGroups\" (\"kind\") WHERE \"isSystem\" IS TRUE AND \"kind\" = 'operations';",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"personnel_groups_customer_name_active_unique_idx\" ON \"PersonnelGroups\" (LOWER(TRIM(\"name\"))) WHERE \"kind\" = 'customer_service';",
  "CREATE INDEX IF NOT EXISTS \"email_address_search_trgm_idx\" ON \"Emails\" USING gin ((lower(coalesce(\"from\", '') || ' ' || coalesce(\"to\", '') || ' ' || coalesce(\"cc\", '') || ' ' || coalesce(\"bcc\", ''))) gin_trgm_ops);",
  "CREATE INDEX IF NOT EXISTS \"email_reply_to_idx\" ON \"Emails\" (\"replyTo\");",
  "CREATE INDEX IF NOT EXISTS \"email_rfc_references_trgm_idx\" ON \"Emails\" USING gin (\"rfcReferences\" gin_trgm_ops);",
  "CREATE INDEX IF NOT EXISTS \"email_account_lower_from_received_idx\" ON \"Emails\" (\"accountId\", lower(\"from\"), \"receivedAt\" DESC) WHERE \"direction\" = 'incoming';",
  "CREATE INDEX IF NOT EXISTS \"email_account_norm_from_received_idx\" ON \"Emails\" (\"accountId\", lower(btrim(regexp_replace(\"from\", '^.*<([^>]+)>.*$', '\\1'))), \"receivedAt\" DESC) WHERE \"direction\" = 'incoming';",
  "CREATE INDEX IF NOT EXISTS \"email_account_folder_received_idx\" ON \"Emails\" (\"accountId\", \"folder\", \"receivedAt\" DESC);",
  "CREATE INDEX IF NOT EXISTS \"email_assigned_replied_received_idx\" ON \"Emails\" (\"assignedTo\", \"isReplied\", \"receivedAt\" DESC);",
  "CREATE INDEX IF NOT EXISTS \"email_account_spam_pending_idx\" ON \"Emails\" (\"accountId\", \"receivedAt\" DESC) WHERE \"spamAnalyzed\" IS DISTINCT FROM true;",
  "CREATE INDEX IF NOT EXISTS \"email_outgoing_replied_subject_idx\" ON \"Emails\" (\"accountId\", \"subject\") WHERE \"direction\" = 'outgoing' AND \"isReplied\" = true;",
  "CREATE INDEX IF NOT EXISTS \"email_empty_body_backfill_idx\" ON \"Emails\" (\"accountId\", \"receivedAt\" DESC) WHERE (\"body\" IS NULL OR \"body\" = '') AND (\"htmlBody\" IS NULL OR \"htmlBody\" = '');",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_assignment_ticket_assigned_idx\" ON \"EmailTicketAssignments\" (\"ticketId\", \"assignedAt\");",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_assignment_assignee_assigned_idx\" ON \"EmailTicketAssignments\" (\"assigneeId\", \"assignedAt\");",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_received_at_idx\" ON \"EmailTickets\" (\"receivedAt\" DESC);",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_status_received_idx\" ON \"EmailTickets\" (\"status\", \"receivedAt\" DESC);",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_assigned_at_idx\" ON \"EmailTickets\" (\"assignedAt\");",
  "CREATE INDEX IF NOT EXISTS \"email_ticket_resolved_at_idx\" ON \"EmailTickets\" (\"resolvedAt\") WHERE \"resolutionTime\" IS NOT NULL;",
  "CREATE INDEX IF NOT EXISTS \"email_processing_event_at_ticket_idx\" ON \"EmailProcessingEvents\" (\"eventAt\", \"ticketId\") WHERE \"ticketId\" IS NOT NULL;",
  "CREATE INDEX IF NOT EXISTS \"translation_job_active_queue_idx\" ON \"TranslationJobs\" (\"force\" DESC, \"nextRunAt\" ASC NULLS FIRST, \"updatedAt\" ASC, \"id\" ASC) WHERE \"status\" IN ('queued', 'retrying');",
  "CREATE INDEX IF NOT EXISTS \"translation_job_email_type_updated_idx\" ON \"TranslationJobs\" (\"emailId\", \"type\", \"updatedAt\" DESC);",
  "CREATE INDEX IF NOT EXISTS \"token_usage_log_email_id_idx\" ON \"TokenUsageLogs\" (\"emailId\") WHERE \"emailId\" IS NOT NULL;",
  "CREATE TABLE IF NOT EXISTS mail_owner (\n    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),\n    epoch uuid NOT NULL,\n    pid integer NOT NULL,\n    heartbeat timestamptz NOT NULL,\n    snapshot jsonb\n  );",
  "CREATE TABLE IF NOT EXISTS mail_commands (\n    id uuid PRIMARY KEY,\n    sequence bigserial NOT NULL,\n    kind text NOT NULL,\n    params jsonb NOT NULL,\n    actor integer,\n    state text NOT NULL DEFAULT 'queued',\n    epoch uuid,\n    result jsonb,\n    created timestamptz NOT NULL DEFAULT clock_timestamp()\n  );",
  "CREATE INDEX IF NOT EXISTS mail_commands_pending ON mail_commands(created) WHERE state = 'queued';",
  "CREATE TABLE IF NOT EXISTS mail_ephemeral (\n    key text PRIMARY KEY,\n    value jsonb NOT NULL,\n    expires timestamptz NOT NULL\n  );",
  "CREATE INDEX IF NOT EXISTS mail_ephemeral_expiry ON mail_ephemeral(expires);",
  "CREATE TABLE IF NOT EXISTS mail_history (\n    kind text NOT NULL CHECK(kind IN ('archive', 'inline')),\n    batch text NOT NULL,\n    email integer NOT NULL,\n    digest char(64) NOT NULL,\n    bytes integer NOT NULL,\n    content jsonb NOT NULL,\n    checksum char(64) NOT NULL,\n    PRIMARY KEY(kind, batch, email)\n  );",
  "CREATE INDEX IF NOT EXISTS mail_history_email ON mail_history(email, kind);",
  "CREATE TABLE IF NOT EXISTS mail_history_events (\n    seq bigserial PRIMARY KEY,\n    kind text NOT NULL,\n    batch text NOT NULL,\n    active boolean NOT NULL,\n    created timestamptz NOT NULL DEFAULT now()\n  );",
  "CREATE INDEX IF NOT EXISTS mail_history_event_lookup ON mail_history_events(kind, batch, seq DESC);"
]);

async function seedPersonnelAuthorizationBaseline(sequelize, transaction) {
    const catalog = getPermissionCatalog();
    for (const item of catalog) {
        await sequelize.query(
            `INSERT INTO "PersonnelPermissionCatalog" (
                "permissionKey", "allowedCustomerService", "allowedSupport",
                "allowedOperations", "rootOnly", "prerequisites", "schemaVersion",
                "createdAt", "updatedAt"
            ) VALUES (?, ?, ?, ?, ?, ?::jsonb, 1, NOW(), NOW())
            ON CONFLICT ("permissionKey") DO NOTHING`,
            {
                replacements: [
                    item.key,
                    item.allowedKinds.includes(GROUP_KINDS.CUSTOMER_SERVICE),
                    item.allowedKinds.includes(GROUP_KINDS.SUPPORT),
                    item.allowedKinds.includes(GROUP_KINDS.OPERATIONS),
                    Boolean(item.rootOnly),
                    JSON.stringify(item.prerequisites || []),
                ],
                transaction,
            }
        );
    }

    const defaultGroups = [
        { key: 'customer_service_default', name: '客服组', description: '默认客服人员分组', kind: GROUP_KINDS.CUSTOMER_SERVICE, isSystem: true },
        { key: 'support', name: '支持组', description: '系统支持人员分组', kind: GROUP_KINDS.SUPPORT, isSystem: true },
        { key: 'operations', name: '运营组', description: '系统运营人员分组', kind: GROUP_KINDS.OPERATIONS, isSystem: true },
    ];

    for (const group of defaultGroups) {
        await sequelize.query(
            `INSERT INTO "PersonnelGroups" (
                "key", "name", "description", "kind", "isSystem", "isActive", "version", "createdAt", "updatedAt"
            ) VALUES (?, ?, ?, ?, ?, TRUE, 1, NOW(), NOW())
            ON CONFLICT ("key") DO NOTHING`,
            {
                replacements: [group.key, group.name, group.description, group.kind, group.isSystem],
                transaction,
            }
        );
    }

    const groupRows = await sequelize.query(
        `SELECT "id", "key" FROM "PersonnelGroups" WHERE "key" IN ('customer_service_default', 'support', 'operations')`,
        { transaction, type: QueryTypes.SELECT }
    );
    const groupIdByKey = new Map(groupRows.map(row => [row.key, row.id]));
    const defaultCsGroupId = groupIdByKey.get('customer_service_default');
    const supportGroupId = groupIdByKey.get('support');
    const operationsGroupId = groupIdByKey.get('operations');

    const initialGrants = buildInitialGrantSets(catalog);
    const grantEntries = [
        ...initialGrants.customerServiceBase.map(key => [defaultCsGroupId, key, TIERS.BASE]),
        ...initialGrants.customerServiceLeaderExtra.map(key => [defaultCsGroupId, key, TIERS.LEADER_EXTRA]),
        ...initialGrants.supportBase.map(key => [supportGroupId, key, TIERS.BASE]),
        ...initialGrants.operationsBase.map(key => [operationsGroupId, key, TIERS.BASE]),
    ];

    for (const [groupId, permissionKey, tier] of grantEntries) {
        if (!groupId) continue;
        await sequelize.query(
            `INSERT INTO "PersonnelGroupPermissions" (
                "groupId", "permissionKey", "tier", "createdAt", "updatedAt"
            ) VALUES (?, ?, ?, NOW(), NOW())
            ON CONFLICT ("groupId", "permissionKey", "tier") DO NOTHING`,
            {
                replacements: [groupId, permissionKey, tier],
                transaction,
            }
        );
    }

    const existingControl = await sequelize.query(
        `SELECT "id" FROM "PersonnelAuthorizationControl" WHERE "id" = 1`,
        { transaction, type: QueryTypes.SELECT }
    );
    if (existingControl.length === 0) {
        const [auditRow] = await sequelize.query(
            `INSERT INTO "AuditLogs" (
                "action", "userId", "username", "resource", "details", "success", "createdAt", "updatedAt"
            ) VALUES (
                'personnel.authorization.bootstrap', NULL, 'system', 'personnel_authorization',
                '{"schemaVersion":1,"source":"v2_baseline"}'::jsonb, TRUE, NOW(), NOW()
            ) RETURNING "id"`,
            { transaction, type: QueryTypes.SELECT }
        );
        const [txRow] = await sequelize.query(
            `SELECT pg_current_xact_id()::text AS "transactionId"`,
            { transaction, type: QueryTypes.SELECT }
        );
        const [mutationRow] = await sequelize.query(
            `INSERT INTO "PersonnelAuthorizationMutations" (
                "transactionId", "previousRevision", "revision", "auditLogId", "actorUserId", "action", "createdAt"
            ) VALUES (?, 0, 0, ?, NULL, 'personnel.authorization.bootstrap', NOW())
            ON CONFLICT ("transactionId") DO UPDATE SET "action" = EXCLUDED."action"
            RETURNING "id"`,
            {
                replacements: [txRow.transactionId, auditRow.id],
                transaction,
                type: QueryTypes.SELECT,
            }
        );
        await sequelize.query(
            `INSERT INTO "PersonnelAuthorizationControl" (
                "id", "defaultCustomerServiceGroupId", "revision", "lastMutationId", "updatedAt"
            ) VALUES (1, ?, 0, ?, NOW())
            ON CONFLICT ("id") DO NOTHING`,
            {
                replacements: [defaultCsGroupId, mutationRow.id],
                transaction,
            }
        );
    }
}

module.exports = {
    id: MIGRATION_ID,
    description: 'MailFlow v2.0.0 clean PostgreSQL core schema, indexes, and authorization baseline',
    transaction: true,
    async up({ sequelize, transaction }) {
        if (!sequelize || (typeof sequelize.getDialect === 'function' && sequelize.getDialect() !== 'postgres')) {
            throw new Error(`Migration ${MIGRATION_ID} requires PostgreSQL`);
        }

        await sequelize.query(`SET LOCAL lock_timeout = '10s'`, { transaction });
        await sequelize.query(`SET LOCAL statement_timeout = '120s'`, { transaction });

        for (const sql of CORE_DDL_STATEMENTS) {
            await sequelize.query(sql, { transaction });
        }

        await seedPersonnelAuthorizationBaseline(sequelize, transaction);
    },
    _internal: {
        CORE_DDL_STATEMENTS,
        seedPersonnelAuthorizationBaseline,
    },
};
