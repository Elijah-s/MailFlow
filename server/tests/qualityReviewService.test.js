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

test('candidate query can include ticket category without queryEmail case dedupe', () => {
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
    assert.equal(query.include.length, 1);
    assert.equal(query.include[0].as, 'tickets');
    assert.deepEqual(query.include[0].attributes, []);
    assert.ok(query.whereClause[Op.and]);
});

test('candidate query includes ticket handler when filtering reviewed handler', () => {
    const query = service._internal.buildCandidateQuery({
        accountId: 1,
        filters: {
            reviewedHandlerId: 7,
            receivedFrom: '2026-06-01',
            receivedTo: '2026-06-30',
        },
        requireDateRange: true,
    });

    assert.equal(query.include.length, 1);
    assert.equal(query.include[0].as, 'tickets');
    assert.deepEqual(query.include[0].attributes, []);
    assert.ok(query.whereClause[Op.and]);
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
});

test('non-normal review result requires notes', () => {
    assert.throws(
        () => service._internal.buildCaseUpdatePayload(
            { reviewResult: 'support_issue', reviewNotes: '   ' },
            { reviewResult: null, reviewNotes: null },
            3
        ),
        /reviewNotes is required for non-normal results/
    );

    const updates = service._internal.buildCaseUpdatePayload(
        { status: 'completed', reviewResult: 'support_issue', reviewNotes: '客服未及时回复' },
        { reviewResult: null, reviewNotes: null },
        3,
        new Date('2026-06-26T00:00:00Z')
    );
    assert.equal(updates.reviewedBy, 3);
    assert.equal(updates.reviewResult, 'support_issue');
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
