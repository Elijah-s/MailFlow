const { DEFAULT_AI_TIMEOUT_MS, fetchWithTimeout, toProviderFetchError } = require('../../services/aiFetch');
const {
    Email,
    MailAccount,
} = require('../../models');
const {
    assertMailAccountOperational,
} = require('../../services/mailAccountLifecycleService');

function sendBusyJson(res, err) {
    return res.status(503).json({
        error: err?.message || 'AI provider is busy',
        code: 'AI_PROVIDER_BUSY',
        retryable: true,
    });
}

async function loadOperationalEmailForAiRoute(emailId, options = {}) {
    const id = Number.parseInt(String(emailId || ''), 10);
    if (!Number.isFinite(id) || id <= 0) {
        const error = new Error('邮件不存在');
        error.statusCode = 404;
        throw error;
    }

    const email = await Email.findByPk(id, {
        ...(options.attributes ? { attributes: options.attributes } : {}),
        include: [{
            model: MailAccount,
            attributes: options.accountAttributes || ['id', 'removedAt'],
            required: false,
        }],
    });
    if (!email) {
        const error = new Error('邮件不存在');
        error.statusCode = 404;
        throw error;
    }
    assertMailAccountOperational(email.MailAccount);
    return email;
}

module.exports = {
    DEFAULT_AI_TIMEOUT_MS,
    sendBusyJson,
    loadOperationalEmailForAiRoute,
    fetchWithTimeout,
    toProviderFetchError,
};
