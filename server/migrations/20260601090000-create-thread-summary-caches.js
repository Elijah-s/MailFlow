module.exports = {
    id: '20260601090000-create-thread-summary-caches',
    description: 'Create persistent thread summary cache table',
    async up({ sequelize, transaction }) {
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "ThreadSummaryCaches" (
                "id" SERIAL PRIMARY KEY,
                "cacheKey" VARCHAR(255) NOT NULL,
                "seedEmailId" INTEGER NULL REFERENCES "Emails" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "threadHash" VARCHAR(64) NOT NULL,
                "summaryVersion" VARCHAR(32) NOT NULL,
                "providerId" VARCHAR(100) NULL,
                "model" VARCHAR(100) NULL,
                "summaryJson" TEXT NOT NULL,
                "expiresAt" TIMESTAMPTZ NULL,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(
            'CREATE UNIQUE INDEX IF NOT EXISTS "thread_summary_cache_key_unique_idx" ON "ThreadSummaryCaches" ("cacheKey")',
            { transaction }
        );
        await sequelize.query(
            'CREATE INDEX IF NOT EXISTS "thread_summary_seed_email_id_idx" ON "ThreadSummaryCaches" ("seedEmailId")',
            { transaction }
        );
        await sequelize.query(
            'CREATE INDEX IF NOT EXISTS "thread_summary_thread_hash_idx" ON "ThreadSummaryCaches" ("threadHash")',
            { transaction }
        );
        await sequelize.query(
            'CREATE INDEX IF NOT EXISTS "thread_summary_expires_at_idx" ON "ThreadSummaryCaches" ("expiresAt")',
            { transaction }
        );
    },
};
