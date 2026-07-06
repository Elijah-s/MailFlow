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
});
