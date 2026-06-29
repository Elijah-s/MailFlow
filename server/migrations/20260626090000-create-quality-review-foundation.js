module.exports = {
    id: '20260626090000-create-quality-review-foundation',
    description: 'Create customer support quality review cases and batches',
    async up({ sequelize, transaction }) {
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "QualityReviewBatches" (
                "id" BIGSERIAL PRIMARY KEY,
                "source" VARCHAR(50) NOT NULL,
                "accountId" INTEGER NOT NULL REFERENCES "MailAccounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "createdBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "filters" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "candidateCount" INTEGER NOT NULL DEFAULT 0,
                "createdCount" INTEGER NOT NULL DEFAULT 0,
                "updatedCount" INTEGER NOT NULL DEFAULT 0,
                "skippedDuplicateCount" INTEGER NOT NULL DEFAULT 0,
                "cooldownSkippedCount" INTEGER NOT NULL DEFAULT 0,
                "outcomeSummary" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "status" VARCHAR(20) NOT NULL DEFAULT 'completed',
                "error" TEXT NULL,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "QualityReviewCases" (
                "id" BIGSERIAL PRIMARY KEY,
                "source" VARCHAR(50) NOT NULL,
                "batchId" BIGINT NULL REFERENCES "QualityReviewBatches" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "externalApiLogId" INTEGER NULL,
                "accountId" INTEGER NOT NULL REFERENCES "MailAccounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "targetType" VARCHAR(20) NOT NULL DEFAULT 'email',
                "targetEmailId" INTEGER NOT NULL REFERENCES "Emails" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "targetTicketId" INTEGER NULL REFERENCES "EmailTickets" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "queryEmail" VARCHAR(320) NULL,
                "contextEmailIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
                "contextEmailCount" INTEGER NOT NULL DEFAULT 0,
                "latestMatchedEmailAt" TIMESTAMPTZ NULL,
                "firstMatchedEmailAt" TIMESTAMPTZ NULL,
                "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
                "priority" VARCHAR(20) NOT NULL DEFAULT 'normal',
                "reviewedHandlerId" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "category" VARCHAR(100) NULL,
                "reviewResult" VARCHAR(50) NULL,
                "reviewNotes" TEXT NULL,
                "reviewedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "reviewedAt" TIMESTAMPTZ NULL,
                "lastMatchedAt" TIMESTAMPTZ NULL,
                "sourceMetadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        const indexes = [
            'CREATE INDEX IF NOT EXISTS "quality_review_batch_account_source_idx" ON "QualityReviewBatches" ("accountId", "source", "createdAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_batch_created_by_idx" ON "QualityReviewBatches" ("createdBy", "createdAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_account_query_status_idx" ON "QualityReviewCases" ("accountId", "queryEmail", "status")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_target_status_idx" ON "QualityReviewCases" ("accountId", "targetEmailId", "targetTicketId", "status")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_status_updated_idx" ON "QualityReviewCases" ("status", "updatedAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_source_status_idx" ON "QualityReviewCases" ("source", "status")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_category_status_idx" ON "QualityReviewCases" ("category", "status")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_handler_status_idx" ON "QualityReviewCases" ("reviewedHandlerId", "status")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_batch_idx" ON "QualityReviewCases" ("batchId")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_external_log_idx" ON "QualityReviewCases" ("externalApiLogId")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "quality_review_case_open_target_unique_idx" ON "QualityReviewCases" ("accountId", "targetEmailId") WHERE "status" IN (\'pending\', \'reviewing\')',
            'CREATE INDEX IF NOT EXISTS "email_account_direction_received_idx" ON "Emails" ("accountId", "direction", "receivedAt")',
            'CREATE INDEX IF NOT EXISTS "email_account_direction_category_received_idx" ON "Emails" ("accountId", "direction", "category", "receivedAt")',
            'CREATE INDEX IF NOT EXISTS "email_account_direction_assigned_received_idx" ON "Emails" ("accountId", "direction", "assignedTo", "receivedAt")',
            'CREATE INDEX IF NOT EXISTS "email_ticket_email_id_idx" ON "EmailTickets" ("emailId")',
            'CREATE INDEX IF NOT EXISTS "email_ticket_category_idx" ON "EmailTickets" ("category")',
            'CREATE INDEX IF NOT EXISTS "email_ticket_assigned_to_idx" ON "EmailTickets" ("assignedTo")',
        ];

        for (const sql of indexes) {
            await sequelize.query(sql, { transaction });
        }
    },
};
