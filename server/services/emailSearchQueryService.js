const {
    Email,
    MailAccount,
    User,
    sequelize,
} = require('../models');
const { Op } = require('sequelize');
const { buildReplyProcessWhere } = require('../utils/replyProcessing');
const { resolveWorkflowSearchDateRange } = require('../utils/workflowCutover');
const {
    buildIncomingDirectionWhere,
    shouldRestrictSearchToIncoming,
} = require('../utils/emailSearchScope');
const { buildOperationalEmailWhere } = require('./mailAccountLifecycleService');
const {
    InvalidSearchModeError,
    buildGeneralSearchCondition,
    buildSearchMetric,
    buildSearchSummaryAttributes,
    elapsedMilliseconds,
    formatSearchMetric,
    parseSearchMode,
    resolveMetricMode,
} = require('./emailSearchService');

const { emailPaging } = require('./emailPaging');

async function executeEmailSearch(reqQuery = {}, { cutoverDateValue, userId } = {}) {
    const startedAt = process.hrtime.bigint();
    let searchMode;
    let metricMode;

    try {
        const {
            q,           // General search query (searches subject, from, fromName, to, cc, bcc, body, preview, notes)
            mode,
            subject,     // Search in subject only
            from,        // Search in sender email or name
            to,          // Search in recipient
            hasAttachment, // Filter by attachment
            isRead,      // Filter by read status
            folder,      // Filter by folder
            accountId,   // Filter by account
            dateFrom,    // Date range start
            dateTo,      // Date range end
            limit = 50,  // Max results
            assignedTo,  // Filter by assigned agent
            isReplied,   // Filter by replied status
            handlingStatus, // Filter by handling status
        } = reqQuery;

        searchMode = parseSearchMode(mode);
        metricMode = resolveMetricMode(searchMode, Boolean(q && q.trim()));
        const queryEcho = {
            q,
            mode: searchMode,
            subject,
            from,
            to,
            hasAttachment,
            isRead,
            folder,
            accountId,
            dateFrom,
            dateTo,
            assignedTo,
            isReplied,
            handlingStatus,
        };

        const before=reqQuery.historyBefore;
        if (before!==undefined) {
            if (process.env.MAIL_HISTORY_READ_ENABLED!=='true' || typeof before!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(before)) throw new (require('./emailPaging').InvalidCursorError)('Invalid history range');
            queryEcho.historyBefore=before;
        }
        const where = {};
        const conditions = [];
        const bind = {};
        function bindFilter(key, value) {
            if (!q?.trim()) return value;
            bind[key] = value;
            return sequelize.literal('$' + key);
        }

        // Subject-specific search
        if (subject && subject.trim()) {
            conditions.push({ subject: { [Op.iLike]: bindFilter('subjectPattern', `%${subject.trim()}%`) } });
        }

        // Sender search
        if (from && from.trim()) {
            const fromTerm = bindFilter('fromPattern', `%${from.trim()}%`);
            conditions.push({
                [Op.or]: [
                    { from: { [Op.iLike]: fromTerm } },
                    { fromName: { [Op.iLike]: fromTerm } },
                ],
            });
        }

        // Recipient search
        if (to && to.trim()) {
            conditions.push({ to: { [Op.iLike]: bindFilter('toPattern', `%${to.trim()}%`) } });
        }

        // Attachment filter
        if (hasAttachment !== undefined) {
            where.hasAttachment = hasAttachment === 'true' || hasAttachment === true;
        }

        // Read status filter
        if (isRead !== undefined) {
            where.isRead = isRead === 'true' || isRead === true;
        }

        // Folder filter
        if (folder && folder.trim()) {
            where.folder = { [Op.eq]: bindFilter('folderFilter', folder.trim()) };
        }

        // Account filter
        if (accountId) {
            where.accountId = parseInt(accountId);
        }

        const paging = emailPaging({ ...reqQuery, limit }, ['search', userId, queryEcho, cutoverDateValue]);
        const hasWorkflowFilters = isReplied !== undefined || Boolean(handlingStatus && handlingStatus.trim()) || Boolean(assignedTo);
        const workflowDateRange = resolveWorkflowSearchDateRange({
            dateFrom,
            dateTo,
            hasWorkflowFilters,
            cutoverDateValue,
        });

        const restrictIncoming = shouldRestrictSearchToIncoming({ folder, hasWorkflowFilters });
        if (restrictIncoming) {
            where.direction = buildIncomingDirectionWhere(Op);
        }

        if (workflowDateRange.emptyResult) {
            const response = {
                results: [],
                ...(paging.skipCounts ? {} : { count: 0 }),
                limit: paging.limit,
                offset: paging.offset,
                nextCursor: null,
                query: queryEcho,
            };
            console.info(formatSearchMetric(buildSearchMetric({
                mode: metricMode,
                status: 'ok',
                durationMs: elapsedMilliseconds(startedAt),
                count: 0,
                returned: 0,
            })));
            return response;
        }

        const generalSearch = buildGeneralSearchCondition(q, {
            mode: searchMode,
            sequelize,
            operators: Op,
        });
        if (generalSearch.condition) conditions.unshift(generalSearch.condition);

        // Date range filter
        if (workflowDateRange.effectiveDateFrom || workflowDateRange.effectiveDateTo) {
            where.receivedAt = {};
            if (workflowDateRange.effectiveDateFrom) {
                where.receivedAt[Op.gte] = workflowDateRange.effectiveDateFrom;
            }
            if (workflowDateRange.endExclusive) {
                where.receivedAt[Op.lt] = workflowDateRange.endExclusive;
            } else if (workflowDateRange.effectiveDateTo) {
                where.receivedAt[Op.lte] = workflowDateRange.effectiveDateTo;
            }
        }

        if (before) {
            const {start}=require('../utils/beijingDateRange').beijingDateRange(before,undefined);
            conditions.push({receivedAt:{[Op.lt]:start}});
        }
        // Reply/process status filter
        if (isReplied !== undefined) {
            conditions.push(
                buildReplyProcessWhere({
                    handled: isReplied === 'true' || isReplied === true,
                    Op,
                })
            );
        }

        // Handling status filter
        if (handlingStatus && handlingStatus.trim()) {
            where.handlingStatus = { [Op.eq]: bindFilter('statusFilter', handlingStatus.trim()) };
        }

        // Assigned to filter
        if (assignedTo) {
            if (assignedTo === 'unassigned') {
                where.assignedTo = null;
            } else {
                const agentId = parseInt(assignedTo);
                if (Number.isFinite(agentId)) {
                    where.assignedTo = agentId;
                }
            }
        }

        // Combine all conditions
        if (conditions.length > 0) {
            where[Op.and] = [...(where[Op.and] || []), ...conditions];
        }

        const searchOptions = {
            where: buildOperationalEmailWhere(where),
            attributes: buildSearchSummaryAttributes(sequelize),
            include: [
                {
                    model: MailAccount,
                    attributes: ['email'],
                    where: { removedAt: null },
                    required: true,
                },
                {
                    model: User,
                    as: 'assignee',
                    attributes: ['displayName'],
                },
            ],
            order: paging.order,
            limit: paging.limit + 1,
            offset: paging.offset,
        };
        Object.assign(bind, generalSearch.bind);
        if (Object.keys(bind).length) searchOptions.bind = bind;

        const [count, rows] = paging.after
            ? await Promise.all([
                paging.skipCounts ? undefined : Email.count({ where: searchOptions.where, bind: searchOptions.bind }),
                Email.findAll({ ...searchOptions, where: { [Op.and]: [searchOptions.where, paging.after] } }),
            ])
            : await Email.findAndCountAll(searchOptions).then(result => [result.count, result.rows]);

        const response = {
            ...paging.page(rows, count),
            query: queryEcho,
        };
        console.info(formatSearchMetric(buildSearchMetric({
            mode: metricMode,
            status: 'ok',
            durationMs: elapsedMilliseconds(startedAt),
            count,
            returned: response.results.length,
        })));
        return response;
    } catch (error) {
        if (!(error instanceof InvalidSearchModeError)) {
            console.error(formatSearchMetric(buildSearchMetric({
                mode: metricMode || 'filters_only',
                status: 'error',
                durationMs: elapsedMilliseconds(startedAt),
                error,
            })));
        }
        throw error;
    }
}

module.exports = {
    executeEmailSearch,
};
