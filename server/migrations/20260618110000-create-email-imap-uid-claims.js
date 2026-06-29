module.exports = {
    id: '20260618110000-create-email-imap-uid-claims',
    description: 'Create mailbox-generation IMAP UID claims',
    async up({ sequelize, transaction }) {
        await sequelize.query(`SET LOCAL lock_timeout = '5s'`, { transaction });
        await sequelize.query(`SET LOCAL statement_timeout = '60s'`, { transaction });

        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS "EmailImapUidClaims" (
                "id" BIGSERIAL PRIMARY KEY,
                "accountId" INTEGER NOT NULL REFERENCES "MailAccounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
                "folder" VARCHAR(255) NOT NULL,
                "mailboxFingerprint" VARCHAR(128) NULL,
                "uidValidity" BIGINT NULL,
                "uidValidityKnown" BOOLEAN NOT NULL DEFAULT FALSE,
                "imapUid" BIGINT NOT NULL,
                "emailId" INTEGER NULL REFERENCES "Emails" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `, { transaction });

        await sequelize.query(`
            WITH ranked AS (
                SELECT
                    e."id",
                    e."accountId",
                    e."folder",
                    e."imapUid",
                    ROW_NUMBER() OVER (
                        PARTITION BY e."accountId", e."folder", e."imapUid"
                        ORDER BY e."receivedAt" ASC NULLS LAST, e."id" ASC
                    ) AS rn
                FROM "Emails" e
                WHERE e."imapUid" IS NOT NULL
            )
            INSERT INTO "EmailImapUidClaims" (
                "accountId",
                "folder",
                "mailboxFingerprint",
                "uidValidity",
                "uidValidityKnown",
                "imapUid",
                "emailId",
                "createdAt",
                "updatedAt"
            )
            SELECT
                r."accountId",
                r."folder",
                NULL,
                NULL,
                FALSE,
                r."imapUid",
                r."id",
                NOW(),
                NOW()
            FROM ranked r
            WHERE r.rn = 1
            ON CONFLICT DO NOTHING
        `, { transaction });

        const indexes = [
            `CREATE UNIQUE INDEX IF NOT EXISTS "email_imap_uid_claim_known_unique_idx"
                ON "EmailImapUidClaims" ("accountId", "folder", "mailboxFingerprint", "uidValidity", "imapUid")
                WHERE "uidValidityKnown" = TRUE`,
            `CREATE UNIQUE INDEX IF NOT EXISTS "email_imap_uid_claim_unknown_unique_idx"
                ON "EmailImapUidClaims" ("accountId", "folder", "imapUid")
                WHERE "uidValidityKnown" = FALSE`,
            `CREATE INDEX IF NOT EXISTS "email_imap_uid_claim_email_id_idx"
                ON "EmailImapUidClaims" ("emailId")`,
            `CREATE INDEX IF NOT EXISTS "email_imap_uid_claim_account_folder_idx"
                ON "EmailImapUidClaims" ("accountId", "folder")`,
        ];

        for (const sql of indexes) {
            await sequelize.query(sql, { transaction });
        }
    },
};
