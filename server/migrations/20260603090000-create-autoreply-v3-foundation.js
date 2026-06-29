module.exports = {
    id: '20260603090000-create-autoreply-v3-foundation',
    description: 'Create AutoReply v3 structured knowledge, rule, template, approval, learning, classification, and feedback foundation',
    async up({ sequelize, transaction }) {
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "ReplyTemplates" (
                "id" BIGSERIAL PRIMARY KEY,
                "accountId" INTEGER NULL REFERENCES "MailAccounts" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "key" VARCHAR(120) NOT NULL,
                "name" VARCHAR(200) NOT NULL,
                "product" VARCHAR(80) NULL,
                "scenario" VARCHAR(100) NULL,
                "riskLevel" VARCHAR(30) NOT NULL DEFAULT 'medium',
                "status" VARCHAR(30) NOT NULL DEFAULT 'draft',
                "currentVersionId" BIGINT NULL,
                "createdBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "ReplyTemplateVersions" (
                "id" BIGSERIAL PRIMARY KEY,
                "templateId" BIGINT NOT NULL REFERENCES "ReplyTemplates" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "version" INTEGER NOT NULL,
                "language" VARCHAR(20) NOT NULL DEFAULT 'en',
                "subject" VARCHAR(500) NULL,
                "body" TEXT NOT NULL,
                "bodyZh" TEXT NULL,
                "variables" JSONB NOT NULL DEFAULT '[]'::jsonb,
                "status" VARCHAR(30) NOT NULL DEFAULT 'draft',
                "approvedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "publishedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "approvedAt" TIMESTAMPTZ NULL,
                "publishedAt" TIMESTAMPTZ NULL,
                "rollbackFromVersionId" BIGINT NULL REFERENCES "ReplyTemplateVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "AutomationRules" (
                "id" BIGSERIAL PRIMARY KEY,
                "accountId" INTEGER NULL REFERENCES "MailAccounts" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "key" VARCHAR(120) NOT NULL,
                "name" VARCHAR(200) NOT NULL,
                "product" VARCHAR(80) NULL,
                "scenario" VARCHAR(100) NULL,
                "riskLevel" VARCHAR(30) NOT NULL DEFAULT 'medium',
                "status" VARCHAR(30) NOT NULL DEFAULT 'draft',
                "currentVersionId" BIGINT NULL,
                "createdBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "AutomationRuleVersions" (
                "id" BIGSERIAL PRIMARY KEY,
                "ruleId" BIGINT NOT NULL REFERENCES "AutomationRules" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "version" INTEGER NOT NULL,
                "categoryCondition" JSONB NULL,
                "handlingStatusCondition" JSONB NULL,
                "conditions" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "actions" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "priority" INTEGER NOT NULL DEFAULT 100,
                "status" VARCHAR(30) NOT NULL DEFAULT 'draft',
                "approvedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "publishedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "approvedAt" TIMESTAMPTZ NULL,
                "publishedAt" TIMESTAMPTZ NULL,
                "rollbackFromVersionId" BIGINT NULL REFERENCES "AutomationRuleVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "AutoReplyKnowledgeVersions" (
                "id" BIGSERIAL PRIMARY KEY,
                "version" VARCHAR(80) NOT NULL,
                "product" VARCHAR(80) NULL,
                "sourceType" VARCHAR(40) NOT NULL DEFAULT 'manual',
                "title" VARCHAR(255) NOT NULL,
                "content" TEXT NOT NULL,
                "contentZh" TEXT NULL,
                "categoryCondition" JSONB NULL,
                "scenario" VARCHAR(100) NULL,
                "riskLevel" VARCHAR(30) NOT NULL DEFAULT 'medium',
                "status" VARCHAR(30) NOT NULL DEFAULT 'draft',
                "effectiveFrom" TIMESTAMPTZ NULL,
                "expiresAt" TIMESTAMPTZ NULL,
                "approvedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "publishedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "approvedAt" TIMESTAMPTZ NULL,
                "publishedAt" TIMESTAMPTZ NULL,
                "rollbackFromVersionId" BIGINT NULL REFERENCES "AutoReplyKnowledgeVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "sourceRefs" JSONB NOT NULL DEFAULT '[]'::jsonb,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "AutoReplyApprovalTasks" (
                "id" BIGSERIAL PRIMARY KEY,
                "emailId" INTEGER NULL REFERENCES "Emails" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "draftReplyId" INTEGER NULL REFERENCES "DraftReplies" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "accountId" INTEGER NULL REFERENCES "MailAccounts" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "taskType" VARCHAR(50) NOT NULL,
                "status" VARCHAR(30) NOT NULL DEFAULT 'pending',
                "priority" INTEGER NOT NULL DEFAULT 100,
                "assignedTo" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "resolvedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "resolvedAt" TIMESTAMPTZ NULL,
                "decisionPayload" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "ruleVersionId" BIGINT NULL REFERENCES "AutomationRuleVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "templateVersionId" BIGINT NULL REFERENCES "ReplyTemplateVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "knowledgeVersionId" BIGINT NULL REFERENCES "AutoReplyKnowledgeVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "AutoReplyKnowledgeCandidates" (
                "id" BIGSERIAL PRIMARY KEY,
                "sourceType" VARCHAR(40) NOT NULL,
                "sourceEmailIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
                "candidateType" VARCHAR(30) NOT NULL,
                "product" VARCHAR(80) NULL,
                "categorySuggestion" VARCHAR(100) NULL,
                "handlingStatusSuggestion" VARCHAR(40) NULL,
                "scenario" VARCHAR(100) NULL,
                "riskLevel" VARCHAR(30) NOT NULL DEFAULT 'medium',
                "content" TEXT NOT NULL,
                "contentZh" TEXT NULL,
                "status" VARCHAR(30) NOT NULL DEFAULT 'candidate',
                "reviewedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "publishedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "reviewedAt" TIMESTAMPTZ NULL,
                "publishedAt" TIMESTAMPTZ NULL,
                "publishedRef" JSONB NULL,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "AutoReplyClassifications" (
                "id" BIGSERIAL PRIMARY KEY,
                "emailId" INTEGER NOT NULL REFERENCES "Emails" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "runId" BIGINT NULL REFERENCES "AutoReplyRuns" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "categorySuggestion" VARCHAR(100) NULL,
                "handlingStatusSuggestion" VARCHAR(40) NULL,
                "scenario" VARCHAR(100) NULL,
                "riskLevel" VARCHAR(30) NOT NULL DEFAULT 'unknown',
                "confidence" DOUBLE PRECISION NULL,
                "status" VARCHAR(30) NOT NULL DEFAULT 'suggested',
                "model" VARCHAR(100) NULL,
                "classifierVersion" VARCHAR(80) NULL,
                "evidence" JSONB NOT NULL DEFAULT '[]'::jsonb,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "AutoReplyFeedbacks" (
                "id" BIGSERIAL PRIMARY KEY,
                "emailId" INTEGER NOT NULL REFERENCES "Emails" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "draftReplyId" INTEGER NULL REFERENCES "DraftReplies" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "runId" BIGINT NULL REFERENCES "AutoReplyRuns" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "actorId" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "feedbackType" VARCHAR(30) NOT NULL,
                "originalBody" TEXT NULL,
                "finalBody" TEXT NULL,
                "editSummary" TEXT NULL,
                "templateVersionId" BIGINT NULL REFERENCES "ReplyTemplateVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "ruleVersionId" BIGINT NULL REFERENCES "AutomationRuleVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "knowledgeVersionId" BIGINT NULL REFERENCES "AutoReplyKnowledgeVersions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        const indexes = [
            'CREATE INDEX IF NOT EXISTS "reply_template_key_idx" ON "ReplyTemplates" ("key")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "reply_template_scope_key_unique_idx" ON "ReplyTemplates" (COALESCE("accountId", -1), "key")',
            'CREATE INDEX IF NOT EXISTS "reply_template_account_key_idx" ON "ReplyTemplates" ("accountId", "key")',
            'CREATE INDEX IF NOT EXISTS "reply_template_status_idx" ON "ReplyTemplates" ("status")',
            'CREATE INDEX IF NOT EXISTS "reply_template_product_scenario_idx" ON "ReplyTemplates" ("product", "scenario")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "reply_template_version_unique_idx" ON "ReplyTemplateVersions" ("templateId", "version")',
            'CREATE INDEX IF NOT EXISTS "reply_template_version_template_status_idx" ON "ReplyTemplateVersions" ("templateId", "status")',
            'CREATE INDEX IF NOT EXISTS "reply_template_version_status_idx" ON "ReplyTemplateVersions" ("status")',
            'CREATE INDEX IF NOT EXISTS "automation_rule_key_idx" ON "AutomationRules" ("key")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "automation_rule_scope_key_unique_idx" ON "AutomationRules" (COALESCE("accountId", -1), "key")',
            'CREATE INDEX IF NOT EXISTS "automation_rule_account_key_idx" ON "AutomationRules" ("accountId", "key")',
            'CREATE INDEX IF NOT EXISTS "automation_rule_status_idx" ON "AutomationRules" ("status")',
            'CREATE INDEX IF NOT EXISTS "automation_rule_product_scenario_idx" ON "AutomationRules" ("product", "scenario")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "automation_rule_version_unique_idx" ON "AutomationRuleVersions" ("ruleId", "version")',
            'CREATE INDEX IF NOT EXISTS "automation_rule_version_rule_status_idx" ON "AutomationRuleVersions" ("ruleId", "status")',
            'CREATE INDEX IF NOT EXISTS "automation_rule_version_status_idx" ON "AutomationRuleVersions" ("status")',
            'CREATE INDEX IF NOT EXISTS "automation_rule_version_priority_idx" ON "AutomationRuleVersions" ("priority")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_version_version_idx" ON "AutoReplyKnowledgeVersions" ("version")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_version_product_scenario_idx" ON "AutoReplyKnowledgeVersions" ("product", "scenario")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_version_status_idx" ON "AutoReplyKnowledgeVersions" ("status")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_version_risk_idx" ON "AutoReplyKnowledgeVersions" ("riskLevel")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_version_expires_idx" ON "AutoReplyKnowledgeVersions" ("expiresAt")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_approval_task_email_id_idx" ON "AutoReplyApprovalTasks" ("emailId")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_approval_task_draft_reply_id_idx" ON "AutoReplyApprovalTasks" ("draftReplyId")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_approval_task_account_status_idx" ON "AutoReplyApprovalTasks" ("accountId", "status")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_approval_task_type_status_idx" ON "AutoReplyApprovalTasks" ("taskType", "status")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_approval_task_assigned_status_idx" ON "AutoReplyApprovalTasks" ("assignedTo", "status")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_candidate_type_status_idx" ON "AutoReplyKnowledgeCandidates" ("candidateType", "status")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_candidate_product_scenario_idx" ON "AutoReplyKnowledgeCandidates" ("product", "scenario")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_candidate_category_suggestion_idx" ON "AutoReplyKnowledgeCandidates" ("categorySuggestion")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_knowledge_candidate_status_idx" ON "AutoReplyKnowledgeCandidates" ("status")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_classification_email_created_idx" ON "AutoReplyClassifications" ("emailId", "createdAt")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_classification_run_id_idx" ON "AutoReplyClassifications" ("runId")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_classification_category_suggestion_idx" ON "AutoReplyClassifications" ("categorySuggestion")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_classification_handling_suggestion_idx" ON "AutoReplyClassifications" ("handlingStatusSuggestion")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_classification_status_idx" ON "AutoReplyClassifications" ("status")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_feedback_email_id_idx" ON "AutoReplyFeedbacks" ("emailId")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_feedback_draft_reply_id_idx" ON "AutoReplyFeedbacks" ("draftReplyId")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_feedback_run_id_idx" ON "AutoReplyFeedbacks" ("runId")',
            'CREATE INDEX IF NOT EXISTS "auto_reply_feedback_type_idx" ON "AutoReplyFeedbacks" ("feedbackType")',
        ];

        for (const sql of indexes) {
            await sequelize.query(sql, { transaction });
        }
    },
    async down({ sequelize, transaction }) {
        const tables = [
            'AutoReplyFeedbacks',
            'AutoReplyClassifications',
            'AutoReplyKnowledgeCandidates',
            'AutoReplyApprovalTasks',
            'AutoReplyKnowledgeVersions',
            'AutomationRuleVersions',
            'AutomationRules',
            'ReplyTemplateVersions',
            'ReplyTemplates',
        ];

        for (const tableName of tables) {
            await sequelize.query(`DROP TABLE IF EXISTS "${tableName}" CASCADE`, { transaction });
        }
    },
};
