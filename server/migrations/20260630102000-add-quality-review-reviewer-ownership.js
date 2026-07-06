module.exports = {
    id: '20260630102000-add-quality-review-reviewer-ownership',
    description: 'Add assigned reviewer ownership to quality review cases',
    async up({ sequelize, transaction }) {
        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            ADD COLUMN IF NOT EXISTS "assignedReviewerId" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
        `, { transaction });

        await sequelize.query(`
            ALTER TABLE "QualityReviewCases"
            ADD COLUMN IF NOT EXISTS "assignedReviewerAt" TIMESTAMPTZ NULL
        `, { transaction });

        await sequelize.query(`
            CREATE INDEX IF NOT EXISTS "quality_review_case_assigned_reviewer_status_idx"
            ON "QualityReviewCases" ("assignedReviewerId", "status", "updatedAt")
        `, { transaction });
    },
};
