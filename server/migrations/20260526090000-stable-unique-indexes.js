const UNIQUE_INDEXES = Object.freeze([
    { tableName: 'Users', columns: ['username'], indexName: 'user_username_unique_idx' },
    { tableName: 'Users', columns: ['employeeId'], indexName: 'user_employee_id_unique_idx' },
    { tableName: 'MailAccounts', columns: ['email'], indexName: 'mail_account_email_unique_idx' },
    { tableName: 'Emails', columns: ['messageId'], indexName: 'email_message_id_unique_idx' },
    { tableName: 'TranslationCaches', columns: ['cacheKey'], indexName: 'translation_cache_key_unique_idx' },
    { tableName: 'EmailCategories', columns: ['name'], indexName: 'email_category_name_unique_idx' },
    { tableName: 'AnalyticsReports', columns: ['shareToken'], indexName: 'analytics_report_share_token_unique_idx' },
    { tableName: 'ExternalApiKeys', columns: ['keyHash'], indexName: 'external_api_key_hash_unique_idx' },
]);

function quoteIdent(value) {
    const text = String(value);
    if (!text) {
        throw new Error('Identifier cannot be empty');
    }
    return `"${text.replace(/"/g, '""')}"`;
}

function buildCreateUniqueIndexSql(definition) {
    const columns = definition.columns.map(quoteIdent).join(', ');
    return `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(definition.indexName)} ON ${quoteIdent(definition.tableName)} (${columns})`;
}

module.exports = {
    id: '20260526090000-stable-unique-indexes',
    description: 'Ensure stable named unique indexes used by production schema management',
    transaction: false,
    async up({ sequelize }) {
        if (sequelize.getDialect && sequelize.getDialect() !== 'postgres') {
            throw new Error('stable unique index migration requires postgres');
        }

        for (const definition of UNIQUE_INDEXES) {
            await sequelize.query(buildCreateUniqueIndexSql(definition));
        }
    },
    _internal: {
        UNIQUE_INDEXES,
        buildCreateUniqueIndexSql,
    },
};
