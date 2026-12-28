const test = require('node:test');
const assert = require('node:assert/strict');

const shouldRun = process.env.QUALITY_REVIEW_DB_INTEGRATION === '1';
const maybeTest = shouldRun ? test : test.skip;

const {
    sequelize,
    MailAccount,
    Email,
    EmailTicket,
    QualityReviewBatch,
    QualityReviewCase,
} = require('../models');
const service = require('../services/qualityReviewService');

maybeTest('quality review random and category intake execute against PostgreSQL', async (t) => {
    let accountId = null;
    const emailIds = [];
    t.after(async () => {
        if (accountId) {
            await QualityReviewCase.destroy({ where: { accountId }, force: true }).catch(() => {});
            await QualityReviewBatch.destroy({ where: { accountId }, force: true }).catch(() => {});
            await EmailTicket.destroy({ where: { emailId: emailIds }, force: true }).catch(() => {});
            await Email.destroy({ where: { accountId }, force: true }).catch(() => {});
            await MailAccount.destroy({ where: { id: accountId }, force: true }).catch(() => {});
        }
        await sequelize.close().catch(() => {});
    });

    if (!String(process.env.DB_NAME || '').includes('quality_review_test')) {
        throw new Error('Refusing quality-review integration writes unless DB_NAME includes quality_review_test');
    }

    if (process.env.QUALITY_REVIEW_DB_SYNC === '1') {
        await sequelize.sync({ force: true });
    }

    const suffix = Date.now();
    const account = await MailAccount.create({
        email: `qa-integration-${suffix}@example.com`,
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: `qa-integration-${suffix}`,
        password: 'encrypted-placeholder',
        externalCode: `QA${suffix}`,
        isActive: true,
    });
    accountId = account.id;

    const emailWithEmailCategory = await Email.create({
        messageId: `qa-email-category-${suffix}`,
        accountId: account.id,
        folder: 'INBOX',
        from: `customer-${suffix}@example.com`,
        to: account.email,
        subject: 'QA email category',
        body: 'body',
        preview: 'preview',
        receivedAt: new Date('2026-06-29T03:00:00.000Z'),
        direction: 'incoming',
        category: 'account_refund',
        isReplied: true,
    });

    const emailWithTicketCategory = await Email.create({
        messageId: `qa-ticket-category-${suffix}`,
        accountId: account.id,
        folder: 'INBOX',
        from: `customer-ticket-${suffix}@example.com`,
        to: account.email,
        subject: 'QA ticket category',
        body: 'body',
        preview: 'preview',
        receivedAt: new Date('2026-06-29T04:00:00.000Z'),
        direction: 'incoming',
        category: null,
        isReplied: false,
        handlingStatus: 'replied_closed',
    });
    emailIds.push(emailWithEmailCategory.id, emailWithTicketCategory.id);

    const directReplies = await Email.bulkCreate([
        {
            messageId: `qa-email-category-reply-${suffix}`,
            accountId: account.id,
            folder: 'Sent',
            from: account.email,
            to: emailWithEmailCategory.from,
            subject: 'Re: QA email category',
            body: 'reply',
            preview: 'reply',
            receivedAt: new Date('2026-06-29T03:10:00.000Z'),
            direction: 'outgoing',
            replyTo: emailWithEmailCategory.id,
        },
        {
            messageId: `qa-ticket-category-reply-${suffix}`,
            accountId: account.id,
            folder: 'Sent',
            from: account.email,
            to: emailWithTicketCategory.from,
            subject: 'Re: QA ticket category',
            body: 'reply',
            preview: 'reply',
            receivedAt: new Date('2026-06-29T04:10:00.000Z'),
            direction: 'outgoing',
            replyTo: emailWithTicketCategory.id,
        },
    ]);
    emailIds.push(...directReplies.map(email => email.id));

    await EmailTicket.create({
        emailId: emailWithTicketCategory.id,
        category: 'account_refund',
        status: 'open',
        receivedAt: emailWithTicketCategory.receivedAt,
    });

    const candidates = await service.searchCandidates({
        accountId: account.id,
        filters: {
            category: 'account_refund',
            receivedFrom: '2026-06-29',
            receivedTo: '2026-06-29',
        },
        limit: 10,
    });

    const candidateIds = new Set(candidates.candidates.map(item => Number(item.id)));
    assert.equal(candidates.count, 2);
    assert.equal(candidateIds.has(Number(emailWithEmailCategory.id)), true);
    assert.equal(candidateIds.has(Number(emailWithTicketCategory.id)), true);

    const randomResult = await service.createFromCandidateFilter({
        accountId: account.id,
        filters: {
            receivedFrom: '2026-06-29',
            receivedTo: '2026-06-29',
            category: 'account_refund',
        },
        source: service.SOURCES.RANDOM_SAMPLE,
        sampleSize: 1,
        userId: null,
    });
    assert.equal(randomResult.batch.candidateCount, 2);

    const categoryResult = await service.createFromCandidateFilter({
        accountId: account.id,
        filters: {
            receivedFrom: '2026-06-29',
            receivedTo: '2026-06-29',
            category: 'account_refund',
        },
        source: service.SOURCES.CATEGORY_FILTER,
        userId: null,
    });
    assert.equal(categoryResult.batch.candidateCount, 2);

    const completedCase = await QualityReviewCase.findOne({
        where: { accountId: account.id, targetEmailId: emailWithEmailCategory.id },
    });
    assert.ok(completedCase);
    await completedCase.update({
        status: 'completed',
        reviewResult: 'passed',
        reviewedAt: new Date('2026-07-03T03:00:00.000Z'),
    });

    const juneStats = await service.getStats({
        accountId: account.id,
        businessScope: 'single',
        handlerGroup: 'all',
        from: '2026-06-29',
        to: '2026-06-29',
    });
    assert.equal(juneStats.handlerQuality.reduce((sum, row) => sum + row.reviewedCount, 0), 1);

    const julyStats = await service.getStats({
        accountId: account.id,
        businessScope: 'single',
        handlerGroup: 'all',
        from: '2026-07-03',
        to: '2026-07-03',
    });
    assert.equal(julyStats.handlerQuality.reduce((sum, row) => sum + row.reviewedCount, 0), 0);

    const boundaryEmails = await Email.bulkCreate([
        {
            messageId: `qa-boundary-start-${suffix}`,
            accountId: account.id,
            folder: 'INBOX',
            from: `boundary-start-${suffix}@example.com`,
            to: account.email,
            subject: 'QA exact start boundary',
            body: 'body',
            preview: 'preview',
            receivedAt: new Date('2026-06-30T16:00:00.000Z'),
            direction: 'incoming',
        },
        {
            messageId: `qa-boundary-end-${suffix}`,
            accountId: account.id,
            folder: 'INBOX',
            from: `boundary-end-${suffix}@example.com`,
            to: account.email,
            subject: 'QA exact end boundary',
            body: 'body',
            preview: 'preview',
            receivedAt: new Date('2026-07-31T15:59:59.999Z'),
            direction: 'incoming',
        },
        {
            messageId: `qa-boundary-after-${suffix}`,
            accountId: account.id,
            folder: 'INBOX',
            from: `boundary-after-${suffix}@example.com`,
            to: account.email,
            subject: 'QA after exact end boundary',
            body: 'body',
            preview: 'preview',
            receivedAt: new Date('2026-07-31T16:00:00.000Z'),
            direction: 'incoming',
        },
    ]);
    emailIds.push(...boundaryEmails.map(email => email.id));
    await QualityReviewCase.bulkCreate([
        {
            source: service.SOURCES.MANUAL_BATCH,
            accountId: account.id,
            targetEmailId: boundaryEmails[0].id,
            status: 'completed',
            reviewResult: 'passed',
            reviewedAt: new Date('2026-08-01T01:00:00.000Z'),
            reviewedHandlerId: null,
            reviewedHandlerDepartmentSnapshot: 'agent',
        },
        {
            source: service.SOURCES.MANUAL_BATCH,
            accountId: account.id,
            targetEmailId: boundaryEmails[1].id,
            status: 'completed',
            reviewResult: 'failed',
            reviewedAt: new Date('2026-08-01T02:00:00.000Z'),
            reviewedHandlerId: null,
            reviewedHandlerDepartmentSnapshot: 'unknown',
        },
        {
            source: service.SOURCES.MANUAL_BATCH,
            accountId: account.id,
            targetEmailId: boundaryEmails[2].id,
            status: 'completed',
            reviewResult: 'passed',
            reviewedAt: new Date('2026-08-01T03:00:00.000Z'),
            reviewedHandlerId: null,
            reviewedHandlerDepartmentSnapshot: 'agent',
        },
    ]);

    const exactRange = {
        accountId: account.id,
        businessScope: 'single',
        from: '2026-06-30T16:00:00.000Z',
        to: '2026-07-31T15:59:59.999Z',
    };
    const exactAllStats = await service.getStats({ ...exactRange, handlerGroup: 'all' });
    const exactAgentStats = await service.getStats({ ...exactRange, handlerGroup: 'agent' });
    assert.equal(exactAllStats.handlerQuality.reduce((sum, row) => sum + row.reviewedCount, 0), 2);
    assert.equal(exactAgentStats.handlerQuality.reduce((sum, row) => sum + row.reviewedCount, 0), 1);
    assert.equal(exactAllStats.handlerQuality.some(row => row.handlerId === null), true);
    assert.equal(exactAgentStats.handlerQuality.some(row => row.handlerId === null), true);
});
