const { AutoReplyJob, Email } = require('../../models');

async function enqueueEmail(emailId, { triggerType = 'manual', priority = 100, metadata = {} } = {}) {
    const email = await Email.findByPk(emailId);
    if (!email) {
        const error = new Error('邮件不存在');
        error.status = 404;
        throw error;
    }

    const [job, created] = await AutoReplyJob.findOrCreate({
        where: { emailId: email.id },
        defaults: {
            emailId: email.id,
            accountId: email.accountId,
            triggerType,
            priority,
            status: 'queued',
            nextRunAt: new Date(),
            metadata,
        },
    });

    if (!created && ['failed', 'manual_required', 'blocked'].includes(job.status)) {
        await job.update({
            status: 'queued',
            triggerType,
            priority,
            nextRunAt: new Date(),
            lastError: null,
            metadata: { ...(job.metadata || {}), ...metadata },
        });
    }

    return job;
}

async function listJobs({ status, limit = 50 } = {}) {
    const where = {};
    if (status) where.status = status;
    return AutoReplyJob.findAll({
        where,
        order: [['createdAt', 'DESC']],
        limit: Math.min(Number(limit) || 50, 200),
        include: [{ model: Email, as: 'email' }],
    });
}

module.exports = {
    enqueueEmail,
    listJobs,
};
