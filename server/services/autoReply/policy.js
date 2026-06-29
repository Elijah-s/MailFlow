const { AutoReplyPolicy, MailAccount } = require('../../models');

function sanitizePolicyInput(input = {}) {
    return {
        product: typeof input.product === 'string' ? input.product.trim().slice(0, 80) : null,
        enabled: input.enabled === true,
        autoSendEnabled: input.autoSendEnabled === true,
        allowAttachmentEmails: input.allowAttachmentEmails === true,
        hourlyLimit: clampInteger(input.hourlyLimit, 1, 1, 20),
        dailyLimit: clampInteger(input.dailyLimit, 20, 1, 500),
        minConfidence: clampFloat(input.minConfidence, 0.9, 0.5, 1),
        settings: input.settings && typeof input.settings === 'object' ? input.settings : {},
    };
}

function buildPolicyName(account, product) {
    const productCode = typeof product === 'string' ? product.trim() : '';
    const externalCode = typeof account?.externalCode === 'string' ? account.externalCode.trim() : '';
    const email = typeof account?.email === 'string' ? account.email.trim() : '';
    const accountId = account?.id ? `account-${account.id}` : 'account';
    const label = productCode || externalCode || email || accountId;

    return `${label} 自动回复策略`.slice(0, 200);
}

function clampInteger(value, fallback, min, max) {
    const number = Number(value);
    if (!Number.isInteger(number)) return fallback;
    return Math.min(Math.max(number, min), max);
}

function clampFloat(value, fallback, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(Math.max(number, min), max);
}

async function listAccountPolicies() {
    const accounts = await MailAccount.findAll({
        attributes: ['id', 'email', 'externalCode', 'isActive'],
        include: [{ model: AutoReplyPolicy, as: 'autoReplyPolicy' }],
        order: [['id', 'ASC']],
    });

    return accounts.map(account => {
        const data = account.toJSON();
        return {
            account: {
                id: data.id,
                email: data.email,
                externalCode: data.externalCode,
                isActive: data.isActive,
            },
            policy: data.autoReplyPolicy || {
                name: buildPolicyName(data, data.externalCode),
                accountId: data.id,
                product: data.externalCode || null,
                enabled: false,
                autoSendEnabled: false,
                allowAttachmentEmails: false,
                hourlyLimit: 1,
                dailyLimit: 20,
                minConfidence: 0.9,
                settings: {},
            },
        };
    });
}

async function upsertAccountPolicy(accountId, input, userId) {
    const account = await MailAccount.findByPk(accountId);
    if (!account) {
        const error = new Error('邮箱账号不存在');
        error.status = 404;
        throw error;
    }

    const sanitized = sanitizePolicyInput(input);
    const values = {
        ...sanitized,
        name: buildPolicyName(account, sanitized.product),
        accountId,
        updatedBy: userId || null,
    };

    const [policy] = await AutoReplyPolicy.upsert(values, { returning: true });
    return policy;
}

module.exports = {
    listAccountPolicies,
    upsertAccountPolicy,
    sanitizePolicyInput,
    buildPolicyName,
};
