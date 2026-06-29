module.exports = {
    id: '20260611103000-create-reply-faq-foundation',
    description: 'Create reply FAQ items and revision history tables',
    async up({ sequelize, transaction }) {
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "ReplyFaqs" (
                "id" BIGSERIAL PRIMARY KEY,
                "accountId" INTEGER NOT NULL REFERENCES "MailAccounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "category" VARCHAR(100) NULL,
                "title" VARCHAR(200) NOT NULL,
                "body" TEXT NOT NULL,
                "bodyZh" TEXT NULL,
                "keywords" JSONB NOT NULL DEFAULT '[]'::jsonb,
                "sortOrder" INTEGER NOT NULL DEFAULT 0,
                "enabled" BOOLEAN NOT NULL DEFAULT TRUE,
                "createdBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "updatedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "ReplyFaqRevisions" (
                "id" BIGSERIAL PRIMARY KEY,
                "faqId" BIGINT NOT NULL REFERENCES "ReplyFaqs" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "revision" INTEGER NOT NULL,
                "snapshot" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "changeType" VARCHAR(30) NOT NULL,
                "changeSummary" TEXT NULL,
                "createdBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        const indexes = [
            'CREATE INDEX IF NOT EXISTS "reply_faq_account_enabled_sort_idx" ON "ReplyFaqs" ("accountId", "enabled", "sortOrder")',
            'CREATE INDEX IF NOT EXISTS "reply_faq_account_category_idx" ON "ReplyFaqs" ("accountId", "category")',
            'CREATE INDEX IF NOT EXISTS "reply_faq_account_updated_idx" ON "ReplyFaqs" ("accountId", "updatedAt")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "reply_faq_revision_unique_idx" ON "ReplyFaqRevisions" ("faqId", "revision")',
            'CREATE INDEX IF NOT EXISTS "reply_faq_revision_created_idx" ON "ReplyFaqRevisions" ("faqId", "createdAt")',
        ];

        for (const sql of indexes) {
            await sequelize.query(sql, { transaction });
        }
    },
};
