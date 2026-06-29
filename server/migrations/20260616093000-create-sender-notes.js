module.exports = {
    id: '20260616093000-create-sender-notes',
    description: 'Create sender-level customer notes table',
    async up({ sequelize, transaction }) {
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "SenderNotes" (
                "id" BIGSERIAL PRIMARY KEY,
                "accountId" INTEGER NOT NULL REFERENCES "MailAccounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "senderEmail" VARCHAR(320) NOT NULL,
                "normalizedSenderEmail" VARCHAR(320) NOT NULL,
                "note" TEXT NOT NULL DEFAULT '',
                "source" VARCHAR(50) NOT NULL DEFAULT 'manual',
                "sourceEmailId" INTEGER NULL REFERENCES "Emails" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "createdBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "updatedBy" INTEGER NULL REFERENCES "Users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        const indexes = [
            'CREATE UNIQUE INDEX IF NOT EXISTS "sender_note_account_normalized_sender_unique_idx" ON "SenderNotes" ("accountId", "normalizedSenderEmail")',
            'CREATE INDEX IF NOT EXISTS "sender_note_account_updated_idx" ON "SenderNotes" ("accountId", "updatedAt")',
            'CREATE INDEX IF NOT EXISTS "sender_note_source_email_id_idx" ON "SenderNotes" ("sourceEmailId")',
        ];

        for (const sql of indexes) {
            await sequelize.query(sql, { transaction });
        }
    },
};
