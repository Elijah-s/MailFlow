const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const service = require('../services/qualityReviewService');
const { ACCOUNT_LIFECYCLE_CODES } = require('../services/mailAccountLifecycleService');

test('validateDateRange enforces 31 day maximum span', () => {
    assert.doesNotThrow(() => service._internal.validateDateRange('2026-06-01', '2026-06-30'));
    assert.throws(
        () => service._internal.validateDateRange('2026-06-01', '2026-07-15'),
        /date range must not exceed 31 days/
    );
});

test('validateDateRange expands date-only end date to end of day', () => {
    const range = service._internal.validateDateRange('2026-06-29', '2026-06-29');
    assert.equal(range.from.getFullYear(), 2026);
    assert.equal(range.from.getMonth(), 5);
    assert.equal(range.from.getDate(), 29);
    assert.equal(range.from.getHours(), 0);
    assert.equal(range.to.getFullYear(), 2026);
    assert.equal(range.to.getMonth(), 5);
    assert.equal(range.to.getDate(), 29);
    assert.equal(range.to.getHours(), 23);
    assert.equal(range.to.getMinutes(), 59);
    assert.equal(range.to.getSeconds(), 59);
    assert.equal(range.to.getMilliseconds(), 999);
});

test('stats date range remains unbounded when no dates are provided', () => {
    assert.equal(service._internal.parseStatsDateRange({}), null);
    assert.equal(service._internal.parseStatsDateRange({ from: '', to: '' }), null);
    assert.deepEqual(service._internal.buildStatsTargetEmailIncludes(null), []);
});

test('stats date range filters the associated email receivedAt only when selected', () => {
    const range = service._internal.parseStatsDateRange({ from: '2026-06-01', to: '2026-06-02' });
    assert.equal(range.from.getFullYear(), 2026);
    assert.equal(range.from.getMonth(), 5);
    assert.equal(range.from.getDate(), 1);
    assert.equal(range.to.getFullYear(), 2026);
    assert.equal(range.to.getMonth(), 5);
    assert.equal(range.to.getDate(), 2);
    assert.equal(range.to.getHours(), 23);
    const [include] = service._internal.buildStatsTargetEmailIncludes(range);
    assert.equal(include.as, 'targetEmail');
    assert.equal(include.required, true);
    assert.deepEqual(include.attributes, []);
    assert.ok(include.where.receivedAt[Op.between]);
});

test('stats use one email-received cohort regardless of later workflow event dates', async () => {
    const { MailAccount, QualityReviewCase } = require('../models');
    const originalAccountFindByPk = MailAccount.findByPk;
    const originalFindAll = QualityReviewCase.findAll;
    const queries = [];
    try {
        MailAccount.findByPk = async () => ({ id: 3, removedAt: null });
        QualityReviewCase.findAll = async query => {
            queries.push(query);
            if (queries.length === 1) {
                return [{
                    assignedReviewerId: 3,
                    assignedReviewer: { displayName: '质检A' },
                    assignedReviewerAt: new Date('2026-07-02T01:00:00Z'),
                    reviewedAt: new Date('2026-07-03T01:00:00Z'),
                    status: 'completed',
                    reviewResult: 'passed',
                    autoClaimedOnComplete: false,
                }];
            }
            if (queries.length === 2) {
                return [{
                    reviewedHandlerId: 8,
                    reviewedHandler: { displayName: '客服A' },
                    reviewedAt: new Date('2026-07-03T01:00:00Z'),
                    status: 'completed',
                    reviewResult: 'passed',
                    category: 'account_refund',
                }];
            }
            return [{ category: 'account_refund' }];
        };

        const result = await service.getStats({
            accountId: 3,
            businessScope: 'single',
            handlerGroup: 'agent',
            from: '2026-06-01',
            to: '2026-06-30',
        });

        assert.equal(queries.length, 3);
        for (const query of queries) {
            const targetEmail = query.include?.find(item => item.as === 'targetEmail');
            assert.ok(targetEmail, 'each statistics query must join the target email');
            assert.equal(targetEmail.required, true);
            assert.ok(targetEmail.where.receivedAt[Op.between]);
            assert.equal(query.where.createdAt, undefined);
            assert.equal(query.where.reviewedAt, undefined);
        }
        assert.equal(result.reviewerWorkload[0].claimedCount, 1);
        assert.equal(result.reviewerWorkload[0].completedCount, 1);
        assert.equal(result.handlerQuality[0].reviewedCount, 1);
        assert.equal(result.handlerQuality[0].passedCount, 1);
        assert.deepEqual(result.failedCategories, [{ category: 'account_refund', count: 1 }]);
    } finally {
        MailAccount.findByPk = originalAccountFindByPk;
        QualityReviewCase.findAll = originalFindAll;
    }
});

test('candidate query can include ticket category without fragile ticket join aliases', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            category: 'account_refund',
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
        },
        requireDateRange: true,
        includeTicketCategory: true,
    });

    assert.equal(query.whereClause.accountId, 1);
    assert.equal(query.include.length, 0);
    assert.ok(query.whereClause[Op.and]);
    const categoryCondition = query.whereClause[Op.and].find(condition => condition[Op.or]?.some?.(item => item.category === 'account_refund'));
    const orConditions = categoryCondition[Op.or];
    assert.equal(orConditions[0].category, 'account_refund');
    assert.match(orConditions[1].val, /EXISTS/);
    assert.match(orConditions[1].val, /"EmailTickets"/);
    assert.doesNotMatch(orConditions[1].val, /\$tickets\./);
});

test('candidate query includes ticket handler through exists filter', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            reviewedHandlerId: 7,
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
        },
        requireDateRange: true,
    });

    assert.equal(query.include.length, 0);
    assert.ok(query.whereClause[Op.and]);
    const handlerCondition = query.whereClause[Op.and].find(condition => condition[Op.or]?.some?.(item => item.assignedTo === 7));
    const orConditions = handlerCondition[Op.or];
    assert.equal(orConditions[0].assignedTo, 7);
    assert.match(orConditions[1].val, /"assignedTo" = 7/);
});

test('candidate query excludes spam category and spam folders by default', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
        },
        requireDateRange: true,
    });

    const andConditions = query.whereClause[Op.and];
    assert.ok(andConditions);
    assert.ok(andConditions.some(condition => condition[Op.or]?.some?.(item => item.category?.[Op.notIn]?.includes('spam'))));
    assert.ok(andConditions.some(condition => condition[Op.and]?.some?.(item => item[Op.or]?.some?.(part => part.folder?.[Op.notILike] === '%spam%'))));
    assert.ok(andConditions.some(condition => String(condition.val || '').includes('quality_review_spam_ticket_filter')));
});

test('candidate query requires a direct outgoing reply by default', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
        },
        requireDateRange: true,
    });

    const andConditions = query.whereClause[Op.and];
    const replyCondition = andConditions.find(condition => String(condition.val || '').includes('quality_review_reply_filter'));
    assert.ok(replyCondition);
    assert.match(replyCondition.val, /"quality_review_reply_filter"\."replyTo" = "Email"\."id"/);
    assert.match(replyCondition.val, /"quality_review_reply_filter"\."direction" = 'outgoing'/);
    assert.equal(andConditions.some(condition => condition[Op.or]?.some?.(item => item.isReplied === true)), false);
    assert.equal(andConditions.some(condition => condition[Op.or]?.some?.(item => item.handlingStatus)), false);
});

test('candidate query can opt out of default reply requirement', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
            requireReply: false,
        },
        requireDateRange: true,
    });

    const andConditions = query.whereClause[Op.and] || [];
    assert.equal(andConditions.some(condition => String(condition.val || '').includes('quality_review_reply_filter')), false);
});

test('candidate isReplied filter does not bypass direct reply requirement', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
            isReplied: true,
        },
        requireDateRange: true,
    });

    const andConditions = query.whereClause[Op.and] || [];
    assert.equal(query.whereClause.isReplied, true);
    assert.ok(andConditions.some(condition => String(condition.val || '').includes('quality_review_reply_filter')));
});

test('candidate query can opt out of default spam exclusion', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
            excludeSpam: false,
        },
        requireDateRange: true,
    });

    const andConditions = query.whereClause[Op.and] || [];
    assert.equal(andConditions.some(condition => String(condition.val || '').includes('quality_review_spam_ticket_filter')), false);
});

test('case list, detail, update, and batch list require accountId', () => {
    assert.throws(
        () => service._internal.buildCaseWhere({ status: 'pending' }),
        /accountId must be a positive integer/
    );
    assert.throws(
        () => service._internal.buildCaseIdentityWhere(1, undefined),
        /accountId must be a positive integer/
    );

    const where = service._internal.buildCaseIdentityWhere(12, 3);
    assert.deepEqual(where, { id: 12, accountId: 3 });

    const activeQueueWhere = service._internal.buildCaseWhere({ accountId: 3, excludeIgnored: true });
    assert.deepEqual(activeQueueWhere.status, { [Op.ne]: 'ignored' });

    const ignoredWhere = service._internal.buildCaseWhere({ accountId: 3, status: 'ignored', excludeIgnored: true });
    assert.equal(ignoredWhere.status, 'ignored');

    const ownerWhere = service._internal.buildCaseWhere({ accountId: 3, assignedReviewerId: 9 });
    assert.equal(ownerWhere.assignedReviewerId, 9);

    const unassignedWhere = service._internal.buildCaseWhere({ accountId: 3, assignedReviewerId: 'unassigned' });
    assert.deepEqual(unassignedWhere.assignedReviewerId, { [Op.is]: null });
});

test('case list supports server-side scopes and rejects conflicting reviewer filters', () => {
    const mineActiveWhere = service._internal.buildCaseWhere({ accountId: 3, scope: 'mine_active' }, { id: 9 });
    assert.equal(mineActiveWhere.assignedReviewerId, 9);
    assert.deepEqual(mineActiveWhere.status, { [Op.in]: ['pending', 'reviewing'] });

    const mineAllWhere = service._internal.buildCaseWhere({ accountId: 3, scope: 'mine_all' }, { id: 9 });
    assert.equal(mineAllWhere.assignedReviewerId, 9);
    assert.deepEqual(mineAllWhere.status, { [Op.ne]: 'ignored' });

    const activeWhere = service._internal.buildCaseWhere({ accountId: 3, scope: 'active' }, { id: 9 });
    assert.deepEqual(activeWhere.status, { [Op.in]: ['pending', 'reviewing'] });

    assert.throws(
        () => service._internal.buildCaseWhere({ accountId: 3, scope: 'mine_active', assignedReviewerId: 9 }, { id: 9 }),
        /scope and assignedReviewerId cannot be combined/
    );
    assert.throws(
        () => service._internal.buildCaseWhere({ accountId: 3, scope: 'active', status: 'pending' }, { id: 9 }),
        /scope and status cannot be combined/
    );
    assert.throws(
        () => service._internal.buildCaseWhere({ accountId: 3, assignedReviewerId: 'mine' }, { id: 9 }),
        /assignedReviewerId=mine is not supported/
    );
});

test('case list filters handler group and new result values', () => {
    const where = service._internal.buildCaseWhere({
        accountId: 3,
        handlerGroup: 'agent',
        result: 'failed',
        from: '2026-06-01',
        to: '2026-06-30',
    }, { id: 9 });

    assert.equal(where.reviewedHandlerDepartmentSnapshot, 'agent');
    assert.equal(where.reviewResult, 'failed');
    assert.ok(where.createdAt[Op.between][0] instanceof Date);
    assert.ok(where.createdAt[Op.between][1] instanceof Date);
});

test('case list can opt into reviewedAt date filtering without changing default', () => {
    const createdWhere = service._internal.buildCaseWhere({
        accountId: 3,
        from: '2026-06-01',
        to: '2026-06-30',
    });
    assert.ok(createdWhere.createdAt[Op.between][0] instanceof Date);
    assert.equal(createdWhere.reviewedAt, undefined);

    const reviewedWhere = service._internal.buildCaseWhere({
        accountId: 3,
        from: '2026-06-01',
        to: '2026-06-30',
        dateField: 'reviewedAt',
    });
    assert.ok(reviewedWhere.reviewedAt[Op.between][0] instanceof Date);
    assert.equal(reviewedWhere.createdAt, undefined);
    assert.throws(
        () => service._internal.buildCaseWhere({ accountId: 3, from: '2026-06-01', to: '2026-06-30', dateField: 'updatedAt' }),
        /Invalid dateField/
    );
});

test('quality review detail serializers omit heavy html and thread bodies', () => {
    const email = {
        id: 501,
        messageId: '<m501>',
        rfcInReplyTo: null,
        rfcReferences: null,
        accountId: 3,
        folder: 'INBOX',
        subject: 'Large html email',
        from: 'sender@example.com',
        fromName: 'Sender',
        to: 'support@example.com',
        cc: null,
        direction: 'incoming',
        replyTo: null,
        receivedAt: new Date('2026-07-01T00:00:00.000Z'),
        category: 'account_refund',
        handlingStatus: 'open',
        status: 'pending',
        isReplied: true,
        isForwarded: false,
        assignedTo: null,
        body: 'Readable body',
        htmlBody: '<div>'.repeat(2000),
        preview: 'Preview body',
    };

    const readable = service._internal.serializeEmail(email, { bodyMode: 'readable', includeHtmlBody: false });
    assert.equal(readable.body, 'Readable body');
    assert.equal(Object.hasOwn(readable, 'htmlBody'), false);

    const preview = service._internal.serializeEmail(email, { bodyMode: 'preview', includeHtmlBody: false });
    assert.equal(preview.preview, 'Preview body');
    assert.equal(Object.hasOwn(preview, 'body'), false);
    assert.equal(Object.hasOwn(preview, 'htmlBody'), false);

    const full = service._internal.serializeEmail(email);
    assert.equal(full.body, 'Readable body');
    assert.equal(full.htmlBody, email.htmlBody);
});

test('readable serializer extracts text from html-only email without returning html', () => {
    const email = {
        id: 502,
        accountId: 3,
        subject: 'Html only',
        from: 'sender@example.com',
        to: 'support@example.com',
        direction: 'incoming',
        receivedAt: new Date('2026-07-01T00:00:00.000Z'),
        body: '',
        htmlBody: '<div>Hello<br>World</div><style>.x{}</style>',
        preview: '',
    };

    const readable = service._internal.serializeEmail(email, { bodyMode: 'readable', includeHtmlBody: false });
    assert.match(readable.body, /Hello/);
    assert.match(readable.body, /World/);
    assert.equal(Object.hasOwn(readable, 'htmlBody'), false);
});

test('quality review thread attribute contract keeps reply linkage while excluding htmlBody', () => {
    const attrs = service._internal.QUALITY_REVIEW_THREAD_ATTRIBUTES;
    for (const field of ['id', 'accountId', 'direction', 'replyTo', 'receivedAt', 'subject', 'from', 'fromName', 'to', 'category', 'status', 'handlingStatus', 'preview']) {
        assert.ok(attrs.includes(field), `${field} should be selected for quality review thread timeline`);
    }
    assert.equal(attrs.includes('body'), false);
    assert.equal(attrs.includes('htmlBody'), false);
});

test('translation and thread summary server caches use 45 day ttl', () => {
    const translationService = require('../services/translationService');
    const threadSummary = require('../services/threadSummary');

    assert.equal(translationService._internal.DEFAULT_TRANSLATION_CACHE_TTL_DAYS, 45);
    assert.equal(threadSummary._internal.CACHE_TTL_DAYS, 45);
});

test('quality review candidate search rejects removed account before candidate query', async () => {
    const { MailAccount, Email } = require('../models');
    const originalFindByPk = MailAccount.findByPk;
    const originalCount = Email.count;
    try {
        MailAccount.findByPk = async () => ({ id: 3, removedAt: new Date('2026-07-25T00:00:00Z') });
        Email.count = async () => {
            throw new Error('candidate query should not run for removed accounts');
        };

        await assert.rejects(
            () => service.searchCandidates({ accountId: 3, filters: {}, page: 1, limit: 20 }),
            error => error.code === ACCOUNT_LIFECYCLE_CODES.REMOVED,
        );
    } finally {
        MailAccount.findByPk = originalFindByPk;
        Email.count = originalCount;
    }
});

test('quality review case update rejects removed account before mutating case', async () => {
    const { sequelize, MailAccount, QualityReviewCase } = require('../models');
    const originals = {
        transaction: sequelize.transaction,
        findByPk: MailAccount.findByPk,
        caseFindOne: QualityReviewCase.findOne,
    };
    try {
        sequelize.transaction = async callback => callback({ LOCK: { UPDATE: 'UPDATE' } });
        MailAccount.findByPk = async () => ({ id: 3, removedAt: new Date('2026-07-25T00:00:00Z') });
        QualityReviewCase.findOne = async () => {
            throw new Error('case row should not be loaded for removed accounts');
        };

        await assert.rejects(
            () => service.updateCase(12, { status: 'completed', reviewResult: 'passed' }, 9, 3),
            error => error.code === ACCOUNT_LIFECYCLE_CODES.REMOVED,
        );
    } finally {
        sequelize.transaction = originals.transaction;
        MailAccount.findByPk = originals.findByPk;
        QualityReviewCase.findOne = originals.caseFindOne;
    }
});

test('balanced random sampling prioritizes handlers with lower existing review counts', () => {
    const plan = service._internal.selectBalancedCandidateRows({
        candidates: [
            { id: 101, reviewedHandlerId: 1, reviewedHandlerName: '高负载' },
            { id: 201, reviewedHandlerId: 2, reviewedHandlerName: '中负载' },
            { id: 301, reviewedHandlerId: 3, reviewedHandlerName: '低负载' },
            { id: 302, reviewedHandlerId: 3, reviewedHandlerName: '低负载' },
        ],
        existingCounts: new Map([[1, 5], [2, 1], [3, 0]]),
        limit: 3,
        random: () => 0,
    });

    assert.deepEqual(plan.selected.map(item => item.id), [301, 201, 302]);
    assert.deepEqual(
        plan.handlerDistribution.map(item => ({
            id: item.reviewedHandlerId,
            existing: item.existingCount,
            candidates: item.candidateCount,
            selected: item.selectedCount,
        })),
        [
            { id: 3, existing: 0, candidates: 2, selected: 2 },
            { id: 2, existing: 1, candidates: 1, selected: 1 },
            { id: 1, existing: 5, candidates: 1, selected: 0 },
        ]
    );
});

test('balanced random sampling continues when a handler candidate pool is exhausted', () => {
    const plan = service._internal.selectBalancedCandidateRows({
        candidates: [
            { id: 101, reviewedHandlerId: 1, reviewedHandlerName: '少候选' },
            { id: 201, reviewedHandlerId: 2, reviewedHandlerName: '多候选' },
            { id: 202, reviewedHandlerId: 2, reviewedHandlerName: '多候选' },
            { id: 203, reviewedHandlerId: 2, reviewedHandlerName: '多候选' },
        ],
        existingCounts: new Map([[1, 0], [2, 0]]),
        limit: 4,
        random: () => 0,
    });

    assert.deepEqual([...plan.selected.map(item => item.id)].sort((a, b) => a - b), [101, 201, 202, 203]);
    assert.equal(plan.handlerDistribution.find(item => item.reviewedHandlerId === 1).selectedCount, 1);
    assert.equal(plan.handlerDistribution.find(item => item.reviewedHandlerId === 2).selectedCount, 3);
});

test('reviewed handler list includes zero-record users and left-joins review counts', async () => {
    const { MailAccount, User, QualityReviewCase } = require('../models');
    const originalAccountFindByPk = MailAccount.findByPk;
    const originalUserFindAll = User.findAll;
    const originalCaseFindAll = QualityReviewCase.findAll;
    try {
        MailAccount.findByPk = async () => ({ id: 3, removedAt: null });
        let capturedUserQuery;
        let capturedCaseQuery;
        User.findAll = async query => {
            capturedUserQuery = query;
            return [
                { id: 8, username: 'agent-a', displayName: '客服A', role: 'agent', department: 'agent' },
                { id: 9, username: 'agent-b', displayName: '客服B', role: 'agent', department: 'agent' },
            ];
        };
        QualityReviewCase.findAll = async query => {
            capturedCaseQuery = query;
            return [
                { reviewedHandlerId: 8, status: 'completed', reviewResult: 'passed' },
                { reviewedHandlerId: 8, status: 'completed', reviewResult: 'failed' },
            ];
        };

        const result = await service.listReviewedHandlers({
            accountId: 3,
            handlerGroup: 'agent',
            reviewedHandlerId: 8,
            from: '2026-06-01',
            to: '2026-06-30',
            dateField: 'reviewedAt',
        });

        assert.deepEqual(capturedUserQuery.where, { department: 'agent' });
        assert.deepEqual(capturedCaseQuery.where.reviewedHandlerId, { [Op.in]: [8, 9] });
        assert.equal(capturedCaseQuery.where.accountId, 3);
        assert.ok(capturedCaseQuery.where.reviewedAt[Op.between]);
        assert.deepEqual(result.handlers, [
            { id: 8, username: 'agent-a', displayName: '客服A', role: 'agent', department: 'agent', reviewedCount: 2, passedCount: 1, failedCount: 1 },
            { id: 9, username: 'agent-b', displayName: '客服B', role: 'agent', department: 'agent', reviewedCount: 0, passedCount: 0, failedCount: 0 },
        ]);
    } finally {
        MailAccount.findByPk = originalAccountFindByPk;
        User.findAll = originalUserFindAll;
        QualityReviewCase.findAll = originalCaseFindAll;
    }
});

test('case summary uses shared case filters and computes pass/fail totals', async () => {
    const { MailAccount, QualityReviewCase } = require('../models');
    const originalAccountFindByPk = MailAccount.findByPk;
    const originalFindAll = QualityReviewCase.findAll;
    try {
        MailAccount.findByPk = async () => ({ id: 3, removedAt: null });
        let capturedQuery;
        QualityReviewCase.findAll = async query => {
            capturedQuery = query;
            return [
                { status: 'completed', reviewResult: 'passed' },
                { status: 'completed', reviewResult: 'failed' },
                { status: 'reviewing', reviewResult: null },
            ];
        };

        const summary = await service.getCaseSummary({
            accountId: 3,
            status: 'completed',
            reviewedHandlerId: 8,
            from: '2026-06-01',
            to: '2026-06-30',
            dateField: 'reviewedAt',
        });

        assert.equal(capturedQuery.where.accountId, 3);
        assert.equal(capturedQuery.where.reviewedHandlerId, 8);
        assert.equal(capturedQuery.where.status, 'completed');
        assert.ok(capturedQuery.where.reviewedAt[Op.between]);
        assert.deepEqual(summary, { total: 3, passed: 1, failed: 1, failedRate: 0.5 });
    } finally {
        MailAccount.findByPk = originalAccountFindByPk;
        QualityReviewCase.findAll = originalFindAll;
    }
});

test('random intake uses balanced handler sampling metadata and latestMatchedEmailAt load window', async () => {
    const { sequelize, MailAccount, Email, EmailTicket, QualityReviewCase, QualityReviewBatch } = require('../models');
    const originals = {
        transaction: sequelize.transaction,
        accountFindByPk: MailAccount.findByPk,
        emailCount: Email.count,
        emailFindAll: Email.findAll,
        ticketFindAll: EmailTicket.findAll,
        caseFindAll: QualityReviewCase.findAll,
        caseFindOne: QualityReviewCase.findOne,
        caseCreate: QualityReviewCase.create,
        batchCreate: QualityReviewBatch.create,
    };
    const createdCases = [];
    const caseFindAllQueries = [];
    let createdBatchPayload;
    try {
        sequelize.transaction = async callback => callback({});
        MailAccount.findByPk = async () => ({ id: 3, removedAt: null });
        Email.count = async () => 4;
        Email.findAll = async query => {
            if (query.raw) {
                return [
                    { id: 101, receivedAt: new Date('2026-07-02T00:00:00Z') },
                    { id: 102, receivedAt: new Date('2026-07-03T00:00:00Z') },
                    { id: 201, receivedAt: new Date('2026-07-04T00:00:00Z') },
                    { id: 301, receivedAt: new Date('2026-07-05T00:00:00Z') },
                ];
            }
            if (!query.where?.id?.[Op.in]) return [];
            const ids = query.where.id[Op.in];
            const usersByEmailId = {
                101: { id: 1, username: 'high', displayName: '高负载', department: 'agent' },
                102: { id: 1, username: 'high', displayName: '高负载', department: 'agent' },
                201: { id: 2, username: 'low', displayName: '低负载', department: 'agent' },
                301: { id: 3, username: 'empty', displayName: '无候选', department: 'agent' },
            };
            return ids.map(id => ({
                id,
                accountId: 3,
                receivedAt: new Date(`2026-07-0${id === 101 ? 2 : id === 102 ? 3 : id === 201 ? 4 : 5}T00:00:00Z`),
                assignedTo: usersByEmailId[id].id,
                assignee: usersByEmailId[id],
            }));
        };
        EmailTicket.findAll = async () => [];
        QualityReviewCase.findAll = async query => {
            caseFindAllQueries.push(query);
            return [
                { reviewedHandlerId: 1 },
                { reviewedHandlerId: 1 },
                { reviewedHandlerId: 1 },
                { reviewedHandlerId: 1 },
                { reviewedHandlerId: 1 },
            ];
        };
        QualityReviewCase.findOne = async () => null;
        QualityReviewCase.create = async payload => {
            createdCases.push(payload);
            return { id: createdCases.length, ...payload };
        };
        QualityReviewBatch.create = async payload => {
            createdBatchPayload = payload;
            return {
                id: 77,
                ...payload,
                update: async updates => Object.assign(createdBatchPayload, updates),
            };
        };

        const result = await service.createFromCandidateFilter({
            accountId: 3,
            filters: {
                handlerGroup: 'agent',
                receivedFrom: '2026-07-01',
                receivedTo: '2026-07-31',
            },
            source: service.SOURCES.RANDOM_SAMPLE,
            sampleSize: 3,
            userId: 9,
        });

        const loadQuery = caseFindAllQueries[0];
        assert.equal(loadQuery.where.accountId, 3);
        assert.equal(loadQuery.where.reviewedHandlerDepartmentSnapshot, 'agent');
        assert.deepEqual(loadQuery.where.reviewedHandlerId, { [Op.in]: [1, 2, 3] });
        assert.ok(loadQuery.where.latestMatchedEmailAt[Op.between]);
        assert.equal(loadQuery.where.createdAt, undefined);
        assert.equal(loadQuery.where.reviewedAt, undefined);
        assert.equal(createdBatchPayload.filters.sampling.strategy, 'balanced_by_handler');
        assert.equal(createdBatchPayload.filters.sampling.loadDateField, 'latestMatchedEmailAt');
        assert.deepEqual(
            createdBatchPayload.filters.sampling.handlerDistribution.map(item => ({
                id: item.reviewedHandlerId,
                existing: item.existingCount,
                candidates: item.candidateCount,
                selected: item.selectedCount,
            })),
            [
                { id: 2, existing: 0, candidates: 1, selected: 1 },
                { id: 3, existing: 0, candidates: 1, selected: 1 },
                { id: 1, existing: 5, candidates: 2, selected: 1 },
            ]
        );
        assert.equal(createdCases.length, 3);
        assert.equal(createdCases.some(item => item.sourceMetadata?.handlerDistribution), false);
        assert.equal(result.batch.id, 77);
    } finally {
        sequelize.transaction = originals.transaction;
        MailAccount.findByPk = originals.accountFindByPk;
        Email.count = originals.emailCount;
        Email.findAll = originals.emailFindAll;
        EmailTicket.findAll = originals.ticketFindAll;
        QualityReviewCase.findAll = originals.caseFindAll;
        QualityReviewCase.findOne = originals.caseFindOne;
        QualityReviewCase.create = originals.caseCreate;
        QualityReviewBatch.create = originals.batchCreate;
    }
});

test('candidate query supports handler group with backend department exists filters', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            handlerGroup: 'agent',
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
        },
        requireDateRange: true,
    });

    const andConditions = query.whereClause[Op.and] || [];
    const departmentCondition = andConditions.find(condition => String(condition.val || '').includes('quality_review_ticket_department_user'));
    assert.ok(departmentCondition);
    assert.match(departmentCondition.val, /MIN\("quality_review_primary_ticket"\."id"\)/);
    assert.match(departmentCondition.val, /quality_review_primary_ticket_exists/);
    assert.match(departmentCondition.val, /NOT EXISTS/);
});

test('failed review result requires notes and completed cases require result', () => {
    assert.throws(
        () => service._internal.buildCaseUpdatePayload(
            { reviewResult: 'failed', reviewNotes: '   ' },
            { reviewResult: null, reviewNotes: null },
            3
        ),
        /reviewNotes is required for failed results/
    );

    assert.throws(
        () => service._internal.buildCaseUpdatePayload(
            { status: 'completed', reviewNotes: '已看完' },
            { reviewResult: null, reviewNotes: null },
            3
        ),
        /reviewResult is required when completing a case/
    );

    const updates = service._internal.buildCaseUpdatePayload(
        { status: 'completed', reviewResult: 'failed', reviewNotes: '客服未及时回复' },
        { reviewResult: null, reviewNotes: null },
        3,
        new Date('2026-06-26T00:00:00Z')
    );
    assert.equal(updates.reviewedBy, 3);
    assert.equal(updates.reviewResult, 'failed');
    assert.equal(updates.assignedReviewerId, 3);
    assert.equal(updates.assignedReviewerAt.toISOString(), '2026-06-26T00:00:00.000Z');
    assert.equal(updates.autoClaimedOnComplete, true);

    const alreadyAssignedUpdates = service._internal.buildCaseUpdatePayload(
        { reviewNotes: '继续由原质检人处理' },
        { reviewResult: null, reviewNotes: null, assignedReviewerId: 8 },
        3,
        new Date('2026-06-26T00:00:00Z')
    );
    assert.equal(alreadyAssignedUpdates.assignedReviewerId, undefined);
});

test('ignored status changes do not auto-assign reviewer workload', () => {
    const updates = service._internal.buildCaseUpdatePayload(
        { status: 'ignored', reviewNotes: '移出队列，不计入质检工作量' },
        { reviewResult: null, reviewNotes: null, assignedReviewerId: null },
        3,
        new Date('2026-06-26T00:00:00Z')
    );

    assert.equal(updates.status, 'ignored');
    assert.equal(updates.reviewNotes, '移出队列，不计入质检工作量');
    assert.equal(updates.assignedReviewerId, undefined);
    assert.equal(updates.assignedReviewerAt, undefined);

    const ignoredCaseUpdates = service._internal.buildCaseUpdatePayload(
        { reviewNotes: '补充忽略原因' },
        { status: 'ignored', reviewResult: null, reviewNotes: null, assignedReviewerId: null },
        3,
        new Date('2026-06-26T00:00:00Z')
    );
    assert.equal(ignoredCaseUpdates.reviewNotes, '补充忽略原因');
    assert.equal(ignoredCaseUpdates.assignedReviewerId, undefined);
});

test('legacy review results serialize to new pass/fail contract', () => {
    assert.equal(service._internal.serializeReviewResult('normal'), 'passed');
    assert.equal(service._internal.serializeReviewResult('support_issue'), 'failed');
    assert.equal(service._internal.normalizeReviewResult('passed'), 'passed');
    assert.equal(service._internal.normalizeReviewResult('failed'), 'failed');
    assert.throws(() => service._internal.normalizeReviewResult('other'), /Invalid reviewResult/);
});

test('non-owner cannot save a claimed case through update contract', () => {
    assert.doesNotThrow(() => service._internal.assertCanUpdateCase({ assignedReviewerId: null }, 3, { reviewNotes: 'x' }));
    assert.doesNotThrow(() => service._internal.assertCanUpdateCase({ assignedReviewerId: 3 }, 3, { reviewNotes: 'x' }));
    assert.throws(
        () => service._internal.assertCanUpdateCase({ assignedReviewerId: 8 }, 3, { reviewNotes: 'x' }),
        /claimed by another reviewer/
    );
    assert.throws(
        () => service._internal.assertCanUpdateCase({ assignedReviewerId: 8 }, 3, { status: 'ignored' }),
        /claimed by another reviewer/
    );
});

test('claim payload only allows active unowned or self-owned review cases', () => {
    const now = new Date('2026-06-26T00:00:00Z');
    const updates = service._internal.buildCaseClaimPayload(
        { status: 'pending', assignedReviewerId: null, assignedReviewerAt: null },
        3,
        now
    );
    assert.equal(updates.status, 'reviewing');
    assert.equal(updates.assignedReviewerId, 3);
    assert.equal(updates.assignedReviewerAt, now);

    const selfOwnedUpdates = service._internal.buildCaseClaimPayload(
        { status: 'reviewing', assignedReviewerId: 3, assignedReviewerAt: now },
        3,
        new Date('2026-06-27T00:00:00Z')
    );
    assert.equal(selfOwnedUpdates.status, undefined);
    assert.equal(selfOwnedUpdates.assignedReviewerAt, now);

    assert.throws(
        () => service._internal.buildCaseClaimPayload({ status: 'completed', assignedReviewerId: null }, 3, now),
        /Only active quality review cases can be claimed/
    );
    assert.throws(
        () => service._internal.buildCaseClaimPayload({ status: 'reviewing', assignedReviewerId: 8 }, 3, now),
        /already claimed/
    );
});

test('claim-next filters are whitelist-only and reject queue ownership controls', () => {
    assert.deepEqual(service._internal.sanitizeClaimNextFilters({ source: 'random_sample', handlerGroup: 'agent' }), {
        source: 'random_sample',
        handlerGroup: 'agent',
    });
    assert.throws(
        () => service._internal.sanitizeClaimNextFilters({ status: 'pending' }),
        /Invalid claim-next filter: status/
    );
    assert.throws(
        () => service._internal.sanitizeClaimNextFilters({ assignedReviewerId: 'unassigned' }),
        /Invalid claim-next filter: assignedReviewerId/
    );
    assert.throws(
        () => service._internal.sanitizeClaimNextFilters({ unexpected: 'x' }),
        /Invalid claim-next filter: unexpected/
    );
});

test('stats CSV keeps stable Chinese headers', () => {
    const csv = service._internal.buildStatsCsv({
        reviewerWorkload: [{
            reviewerId: 3,
            reviewerName: '支持A',
            claimedCount: 2,
            completedCount: 1,
            activeCount: 1,
            passedCount: 1,
            failedCount: 0,
            autoClaimCompletedCount: 1,
        }],
        handlerQuality: [{
            handlerId: 8,
            handlerName: '客服B',
            reviewedCount: 4,
            passedCount: 3,
            failedCount: 1,
            passedRate: 0.75,
            failedRate: 0.25,
            topCategories: [{ category: 'account_refund', count: 2 }],
        }],
    }, { account_refund: '（账户）退款问题' });
    assert.match(csv, /质检人工作量/);
    assert.match(csv, /客服质量/);
    assert.match(csv, /自动接单即完成/);
    assert.doesNotMatch(csv, /平均完成小时/);
    assert.match(csv, /（账户）退款问题:2/);
});

test('reviewer workload counts auto-claimed completions without completion-hour metrics', () => {
    const rows = [
        {
            assignedReviewerId: 3,
            assignedReviewer: { displayName: '质检A' },
            assignedReviewerAt: new Date('2026-06-10T00:00:00Z'),
            reviewedAt: new Date('2026-06-10T02:00:00Z'),
            status: 'completed',
            reviewResult: 'passed',
            autoClaimedOnComplete: false,
        },
        {
            assignedReviewerId: 3,
            assignedReviewer: { displayName: '质检A' },
            assignedReviewerAt: new Date('2026-06-11T00:00:00Z'),
            reviewedAt: new Date('2026-06-11T10:00:00Z'),
            status: 'completed',
            reviewResult: 'failed',
            autoClaimedOnComplete: true,
        },
    ];

    const [workload] = service._internal.buildReviewerWorkload(rows);
    assert.equal(workload.completedCount, 2);
    assert.equal(workload.passedCount, 1);
    assert.equal(workload.failedCount, 1);
    assert.equal(workload.autoClaimCompletedCount, 1);
    assert.equal(Object.hasOwn(workload, 'averageCompletionHours'), false);
});

test('reviewer workload is not limited to a default month when stats range is empty', () => {
    const rows = [
        {
            assignedReviewerId: 3,
            assignedReviewer: { displayName: '质检A' },
            assignedReviewerAt: new Date('2025-01-01T00:00:00Z'),
            reviewedAt: new Date('2025-01-01T01:00:00Z'),
            status: 'completed',
            reviewResult: 'passed',
            autoClaimedOnComplete: false,
        },
        {
            assignedReviewerId: 3,
            assignedReviewer: { displayName: '质检A' },
            assignedReviewerAt: new Date('2026-06-01T00:00:00Z'),
            reviewedAt: new Date('2026-06-01T01:00:00Z'),
            status: 'completed',
            reviewResult: 'failed',
            autoClaimedOnComplete: false,
        },
    ];
    const [workload] = service._internal.buildReviewerWorkload(rows);
    assert.equal(workload.claimedCount, 2);
    assert.equal(workload.completedCount, 2);
    assert.equal(workload.passedCount, 1);
    assert.equal(workload.failedCount, 1);
});

test('handler quality counts completed results only within the prefiltered email cohort', () => {
    const rows = [
        {
            reviewedHandlerId: 8,
            reviewedHandler: { displayName: '客服A' },
            status: 'pending',
            reviewResult: null,
            category: 'account_refund',
        },
        {
            reviewedHandlerId: 8,
            reviewedHandler: { displayName: '客服A' },
            status: 'completed',
            reviewResult: 'passed',
            reviewedAt: new Date('2026-07-03T01:00:00Z'),
            category: 'usage_question',
        },
    ];

    const [quality] = service._internal.buildHandlerQuality(rows);
    assert.equal(quality.reviewedCount, 1);
    assert.equal(quality.passedCount, 1);
    assert.equal(quality.failedCount, 0);
    assert.deepEqual(quality.topCategories, [{ category: 'usage_question', count: 1 }]);
});

test('failed category chart counts global failed review categories without handler top loss', () => {
    const rows = [
        { category: 'usage_question' },
        { category: 'account_refund' },
        { category: 'usage_question' },
        { category: 'subscription_fee' },
        { category: 'account_refund' },
        { category: 'usage_question' },
        { category: null },
    ];

    const categories = service._internal.buildCategoryCounts(rows, 2);

    assert.deepEqual(categories, [
        { category: 'usage_question', count: 3 },
        { category: 'account_refund', count: 2 },
    ]);
});

test('manual target canonicalization rejects empty selections before database work', async () => {
    await assert.rejects(
        () => service._internal.canonicalizeTargets({ accountId: 1, emailIds: [], ticketIds: [] }),
        /emailIds or ticketIds is required/
    );
});

test('category intake requires explicit category filter', () => {
    assert.throws(
        () => service._internal.validateCandidateIntakeRequest({
            source: service.SOURCES.CATEGORY_FILTER,
            filters: { receivedFrom: '2026-06-01', receivedTo: '2026-06-30' },
        }),
        /category is required/
    );
});

test('findDirectReplies only returns outgoing replies linked to sampled email', () => {
    const replies = service._internal.findDirectReplies([
        { id: 2, direction: 'outgoing', replyTo: 101, receivedAt: '2026-06-29T01:10:00.000Z' },
        { id: 3, direction: 'outgoing', replyTo: 999, receivedAt: '2026-06-29T01:05:00.000Z' },
        { id: 4, direction: 'incoming', replyTo: 101, receivedAt: '2026-06-29T01:00:00.000Z' },
        { id: 5, direction: 'outgoing', replyTo: 101, receivedAt: '2026-06-29T01:20:00.000Z' },
    ], 101);

    assert.deepEqual(replies.map(item => item.id), [2, 5]);
});

test('reviewer list is scoped to support department workload owners', async () => {
    const { User } = require('../models');
    const originalFindAll = User.findAll;
    try {
        let capturedQuery;
        User.findAll = async query => {
            capturedQuery = query;
            return [
                { id: 8, username: 'support-a', displayName: '支持A', role: 'agent', department: 'support' },
            ];
        };

        const result = await service.listReviewers();

        assert.deepEqual(capturedQuery.where, { department: 'support' });
        assert.deepEqual(capturedQuery.attributes, ['id', 'username', 'displayName', 'role', 'department']);
        assert.deepEqual(result.reviewers, [
            { id: 8, username: 'support-a', displayName: '支持A', role: 'agent', department: 'support' },
        ]);
    } finally {
        User.findAll = originalFindAll;
    }
});
