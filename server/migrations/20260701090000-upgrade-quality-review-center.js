module.exports = {
    id: '20260701090000-upgrade-quality-review-center',
    description: 'Upgrade quality review result, ownership, and statistics fields',
    async up({ sequelize, transaction }) {
        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            ADD COLUMN IF NOT EXISTS "legacyReviewResult" VARCHAR(50) NULL
        `, { transaction });

        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            ADD COLUMN IF NOT EXISTS "reviewedHandlerDepartmentSnapshot" VARCHAR(30) NOT NULL DEFAULT 'unknown'
        `, { transaction });

        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            ADD COLUMN IF NOT EXISTS "autoClaimedOnComplete" BOOLEAN NOT NULL DEFAULT FALSE
        `, { transaction });

        await sequelize.query(`
            UPDATE "QualityReviewCases"
            SET "legacyReviewResult" = "reviewResult"
            WHERE "reviewResult" IN ('normal', 'support_issue', 'policy_issue', 'other')
              AND "legacyReviewResult" IS NULL
        `, { transaction });

        await sequelize.query(`
            UPDATE "QualityReviewCases"
            SET "reviewResult" = 'passed'
            WHERE "reviewResult" = 'normal'
        `, { transaction });

        await sequelize.query(`
            UPDATE "QualityReviewCases"
            SET "reviewResult" = 'failed'
            WHERE "reviewResult" IN ('support_issue', 'policy_issue', 'other')
        `, { transaction });

        await sequelize.query(`
            UPDATE "QualityReviewCases" AS q
            SET "reviewedHandlerDepartmentSnapshot" = COALESCE(u."department"::text, 'unknown')
            FROM "Users" AS u
            WHERE q."reviewedHandlerId" = u."id"
        `, { transaction });

        const indexes = [
            'CREATE INDEX IF NOT EXISTS "quality_review_case_handler_department_created_idx" ON "QualityReviewCases" ("accountId", "reviewedHandlerDepartmentSnapshot", "createdAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_assigned_at_idx" ON "QualityReviewCases" ("accountId", "assignedReviewerId", "assignedReviewerAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_result_reviewed_at_idx" ON "QualityReviewCases" ("accountId", "reviewResult", "reviewedAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_handler_reviewed_at_idx" ON "QualityReviewCases" ("accountId", "reviewedHandlerId", "reviewedAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_status_created_idx" ON "QualityReviewCases" ("accountId", "status", "createdAt")',
            'CREATE INDEX IF NOT EXISTS "quality_review_case_reviewer_reviewed_at_idx" ON "QualityReviewCases" ("accountId", "assignedReviewerId", "reviewedAt")',
        ];

        for (const sql of indexes) {
            await sequelize.query(sql, { transaction });
        }
    },
    async down({ sequelize, transaction }) {
        const indexes = [
            'DROP INDEX IF EXISTS "quality_review_case_reviewer_reviewed_at_idx"',
            'DROP INDEX IF EXISTS "quality_review_case_status_created_idx"',
            'DROP INDEX IF EXISTS "quality_review_case_handler_reviewed_at_idx"',
            'DROP INDEX IF EXISTS "quality_review_case_result_reviewed_at_idx"',
            'DROP INDEX IF EXISTS "quality_review_case_assigned_at_idx"',
            'DROP INDEX IF EXISTS "quality_review_case_handler_department_created_idx"',
        ];

        for (const sql of indexes) {
            await sequelize.query(sql, { transaction });
        }

        await sequelize.query(`
            UPDATE "QualityReviewCases"
            SET "reviewResult" = "legacyReviewResult"
            WHERE "legacyReviewResult" IS NOT NULL
        `, { transaction });

        await sequelize.query(`
            UPDATE "QualityReviewCases"
            SET "reviewResult" = 'normal'
            WHERE "legacyReviewResult" IS NULL
              AND "reviewResult" = 'passed'
        `, { transaction });

        await sequelize.query(`
            UPDATE "QualityReviewCases"
            SET "reviewResult" = 'other'
            WHERE "legacyReviewResult" IS NULL
              AND "reviewResult" = 'failed'
        `, { transaction });

        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            DROP COLUMN IF EXISTS "autoClaimedOnComplete"
        `, { transaction });

        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            DROP COLUMN IF EXISTS "reviewedHandlerDepartmentSnapshot"
        `, { transaction });

        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            DROP COLUMN IF EXISTS "legacyReviewResult"
        `, { transaction });
    },
};
