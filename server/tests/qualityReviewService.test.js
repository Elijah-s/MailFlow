const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const service = require('../services/qualityReviewService');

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
    assert.deepEqual(service._internal.buildOptionalDateCondition('reviewedAt', null), {});
});

test('stats date range parses explicit dates only when selected', () => {
    const range = service._internal.parseStatsDateRange({ from: '2026-06-01', to: '2026-06-02' });
    assert.equal(range.from.getFullYear(), 2026);
    assert.equal(range.from.getMonth(), 5);
    assert.equal(range.from.getDate(), 1);
    assert.equal(range.to.getFullYear(), 2026);
    assert.equal(range.to.getMonth(), 5);
    assert.equal(range.to.getDate(), 2);
    assert.equal(range.to.getHours(), 23);
    assert.ok(service._internal.buildOptionalDateCondition('reviewedAt', range).reviewedAt[Op.between]);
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
    const range = {
        from: new Date('2026-06-01T00:00:00Z'),
        to: new Date('2026-06-30T23:59:59Z'),
    };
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

    const [workload] = service._internal.buildReviewerWorkload(rows, range);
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
    const [workload] = service._internal.buildReviewerWorkload(rows, null);
    assert.equal(workload.claimedCount, 2);
    assert.equal(workload.completedCount, 2);
    assert.equal(workload.passedCount, 1);
    assert.equal(workload.failedCount, 1);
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
