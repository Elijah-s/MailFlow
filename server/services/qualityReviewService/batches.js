const {
    QualityReviewBatch,
    User,
} = require('../../models');
const {
    requireOperationalAccountId,
    parseLimit,
    parsePositiveInt,
    buildOperationalAccountInclude,
    serializeAccount,
    serializeUser,
} = require('./shared');

async function listBatches(params = {}) {
    const parsedAccountId = await requireOperationalAccountId(params.accountId);
    const limit = parseLimit(params.limit);
    const page = params.page ? parsePositiveInt(params.page, 'page') : 1;
    const whereClause = { accountId: parsedAccountId };
    if (params.source) whereClause.source = params.source;
    const { count, rows } = await QualityReviewBatch.findAndCountAll({
        where: whereClause,
        include: [
            buildOperationalAccountInclude(),
            { model: User, as: 'creator', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
        ],
        order: [['createdAt', 'DESC']],
        limit,
        offset: (page - 1) * limit,
    });
    return {
        batches: rows.map(row => ({
            id: Number(row.id),
            source: row.source,
            account: serializeAccount(row.account),
            createdBy: serializeUser(row.creator),
            filters: row.filters,
            candidateCount: row.candidateCount,
            createdCount: row.createdCount,
            updatedCount: row.updatedCount,
            skippedDuplicateCount: row.skippedDuplicateCount,
            cooldownSkippedCount: row.cooldownSkippedCount,
            outcomeSummary: row.outcomeSummary,
            status: row.status,
            error: row.error,
            createdAt: row.createdAt,
        })),
        count,
        page,
        limit,
    };
}

async function listReviewers() {
    const rows = await User.findAll({
        where: {
            department: 'support',
        },
        attributes: ['id', 'username', 'displayName', 'role', 'department'],
        order: [['displayName', 'ASC']],
    });
    return { reviewers: rows.map(serializeUser) };
}

module.exports = {
    listBatches,
    listReviewers,
};
