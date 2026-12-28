'use strict';

const { hasPermission } = require('../../middleware/permissions');
const { assertMailAccountOperational } = require('../mailAccountLifecycleService');
const { failure } = require('../knowledgeAdmin/errors');

function createFeedbackService({ models = require('../../models') } = {}) {
    const { KnowledgeQaMessage, Email, MailAccount } = models;
    return async function feedback({ id, user, value, reason }) {
        if (!hasPermission(user, 'knowledge:chat:use') || !hasPermission(user, 'email:view')) throw failure('权限不足', 403);
        if (!/^[1-9]\d*$/.test(String(id))) throw failure('回答编号无效', 400);
        if (!['up', 'down'].includes(value) || (reason !== undefined && reason !== null
            && (typeof reason !== 'string' || reason.trim().length > 32))) throw failure('反馈内容无效', 400);
        const message = await KnowledgeQaMessage.findByPk(id);
        if (!message) throw failure('回答不存在', 404);
        const email = await Email.findByPk(message.emailId, { attributes: ['id', 'accountId'],
            include: [{ model: MailAccount, attributes: ['id', 'removedAt'], required: false }] });
        if (!email) throw failure('邮件不存在', 404);
        assertMailAccountOperational(email.MailAccount);
        if (message.status !== 'completed') throw failure('只能评价已完成的回答', 409);
        await message.update({ feedback: value, feedbackReason: value === 'down' ? reason?.trim() || null : null, feedbackBy: user.id });
        return { id: String(message.id), feedback: message.feedback, feedbackReason: message.feedbackReason, feedbackBy: message.feedbackBy };
    };
}

module.exports = { createFeedbackService };
