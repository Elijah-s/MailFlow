const { Op, fn, col, where } = require('sequelize');
const {
    AnalyticsAccountScopeGrant,
    Email,
    MailAccount,
    sequelize,
    sourceMutationSequelize,
} = require('../models');
const { normalizeExternalCode } = require('../utils/externalAccounts');
const { acquireAdvisoryLock, acquireAdvisorySharedLock } = require('./dbLocks');

const ACCOUNT_LIFECYCLE_CODES = Object.freeze({
    NOT_FOUND: 'ACCOUNT_NOT_FOUND',
    REMOVED: 'ACCOUNT_REMOVED',
    ALREADY_EXISTS: 'ACCOUNT_ALREADY_EXISTS',
    RESTORE_CONFIRMATION_REQUIRED: 'ACCOUNT_RESTORE_CONFIRMATION_REQUIRED',
    EXTERNAL_CODE_MISMATCH: 'ACCOUNT_EXTERNAL_CODE_MISMATCH',
    EXTERNAL_CODE_CONFLICT: 'ACCOUNT_EXTERNAL_CODE_CONFLICT',
});

class MailAccountLifecycleError extends Error {
    constructor(code, message, status = 409, details = null) {
        super(message);
        this.name = 'MailAccountLifecycleError';
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

function normalizeMailAccountEmail(value) {
    return String(value || '').trim().toLowerCase();
}

function getMailAccountSourceMutationLockName(accountId) {
    return `mail-account-source-mutation:${accountId}`;
}

function buildOperationalAccountWhere(extra = {}) {
    return {
        ...extra,
        removedAt: null,
    };
}

function buildOperationalEmailWhere(baseWhere = {}) {
    return {
        [Op.and]: [
            baseWhere,
            {
                accountId: {
                    [Op.in]: sequelize.literal(
                        '(SELECT "id" FROM "MailAccounts" WHERE "removedAt" IS NULL)'
                    ),
                },
            },
        ],
    };
}

function isMailAccountRemoved(account) {
    return Boolean(account?.removedAt);
}

function assertMailAccountOperational(account) {
    if (!account) {
        throw new MailAccountLifecycleError(
            ACCOUNT_LIFECYCLE_CODES.NOT_FOUND,
            '邮箱账号不存在',
            404,
        );
    }
    if (isMailAccountRemoved(account)) {
        throw new MailAccountLifecycleError(
            ACCOUNT_LIFECYCLE_CODES.REMOVED,
            '该邮箱已解除接入，无法执行此操作',
        );
    }
    return account;
}

async function findOperationalAccountByPk(accountId, options = {}) {
    const account = await MailAccount.findByPk(accountId, options);
    return account && !isMailAccountRemoved(account) ? account : null;
}

function findAccountByNormalizedEmail(email, options = {}) {
    const normalized = normalizeMailAccountEmail(email);
    if (!normalized) return null;
    return MailAccount.findOne({
        ...options,
        where: {
            [Op.and]: [
                options.where || {},
                where(fn('lower', fn('btrim', col('email'))), normalized),
            ],
        },
    });
}

function buildExistingAccountIdentityError(account) {
    if (account && isMailAccountRemoved(account)) {
        return new MailAccountLifecycleError(
            ACCOUNT_LIFECYCLE_CODES.RESTORE_CONFIRMATION_REQUIRED,
            '该邮箱曾解除接入，确认后可使用新凭据重新接入',
            409,
            {
                account: {
                    id: account.id,
                    email: account.email,
                    externalCode: account.externalCode,
                },
            },
        );
    }

    return new MailAccountLifecycleError(
        ACCOUNT_LIFECYCLE_CODES.ALREADY_EXISTS,
        '该邮箱已经接入系统',
    );
}

function findOperationalEmailByPk(emailId, options = {}) {
    return Email.findByPk(emailId, {
        ...options,
        include: [
            ...(options.include || []),
            {
                model: MailAccount,
                where: { removedAt: null },
                required: true,
            },
        ],
    });
}

function requireCompleteConnectionInput(input) {
    const required = ['email', 'imapHost', 'smtpHost', 'username', 'password'];
    const missing = required.filter(field => !String(input?.[field] || '').trim());
    if (missing.length > 0) {
        const error = new Error(`Missing required mail account fields: ${missing.join(', ')}`);
        error.status = 400;
        throw error;
    }
}

function buildRestoreValues(input, account) {
    requireCompleteConnectionInput(input);
    const requestedCode = normalizeExternalCode(input.externalCode);
    const currentCode = normalizeExternalCode(account.externalCode);
    if (requestedCode && requestedCode !== currentCode) {
        throw new MailAccountLifecycleError(
            ACCOUNT_LIFECYCLE_CODES.EXTERNAL_CODE_MISMATCH,
            `该邮箱必须继续使用原业务线代码 ${currentCode}`,
        );
    }

    return {
        email: normalizeMailAccountEmail(input.email),
        imapHost: String(input.imapHost).trim(),
        imapPort: Number(input.imapPort) || 993,
        smtpHost: String(input.smtpHost).trim(),
        smtpPort: Number(input.smtpPort) || 465,
        username: String(input.username).trim(),
        password: input.password,
        isActive: input.isActive !== false,
        removedAt: null,
        removedBy: null,
    };
}

async function removeMailAccount({
    accountId,
    actorUserId = null,
    accountModel = MailAccount,
    scopeGrantModel = undefined,
    sequelizeInstance = sequelize,
    lockSequelizeInstance = null,
    now = () => new Date(),
    beforeCommit = null,
    afterCommit = null,
} = {}) {
    const sourceLockDb = lockSequelizeInstance
        || (sequelizeInstance === sequelize ? sourceMutationSequelize : sequelizeInstance);
    const sourceMutationLock = await acquireAdvisoryLock(
        sourceLockDb,
        getMailAccountSourceMutationLockName(accountId),
    );
    try {
        const result = await sequelizeInstance.transaction(async transaction => {
            await sequelizeInstance.query('SELECT pg_advisory_xact_lock(7716, 1)', { transaction });
            const account = await accountModel.findByPk(accountId, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!account) {
                throw new MailAccountLifecycleError(
                    ACCOUNT_LIFECYCLE_CODES.NOT_FOUND,
                    '邮箱账号不存在',
                    404,
                );
            }

            const alreadyRemoved = isMailAccountRemoved(account);
            await account.update({
                isActive: false,
                imapHost: null,
                smtpHost: null,
                username: null,
                password: null,
                folders: null,
                removedAt: alreadyRemoved ? account.removedAt : now(),
                removedBy: alreadyRemoved ? account.removedBy : actorUserId,
            }, { transaction });

            const resolvedScopeGrantModel = scopeGrantModel !== undefined
                ? scopeGrantModel
                : (accountModel === MailAccount ? AnalyticsAccountScopeGrant : null);
            const clearedAnalyticsScopeCount = resolvedScopeGrantModel
                ? await resolvedScopeGrantModel.destroy({ where: { accountId: account.id }, transaction })
                : 0;

            if (beforeCommit) await beforeCommit(account.id,transaction);
            return {
                accountId: account.id,
                email: account.email,
                externalCode: account.externalCode,
                alreadyRemoved,
                clearedAnalyticsScopeCount,
            };
        });
        if (afterCommit) await afterCommit(result);
        return result;
    } finally {
        await sourceMutationLock.release();
    }
}

async function withOperationalAccountMutation(
    accountId,
    callback,
    {
        accountModel = MailAccount,
        sequelizeInstance = sequelize,
        lockSequelizeInstance = null,
    } = {},
) {
    const sourceLockDb = lockSequelizeInstance
        || (sequelizeInstance === sequelize ? sourceMutationSequelize : sequelizeInstance);
    const sourceMutationLock = await acquireAdvisorySharedLock(
        sourceLockDb,
        getMailAccountSourceMutationLockName(accountId),
    );
    try {
        const account = await accountModel.findByPk(accountId);
        assertMailAccountOperational(account);
        return await callback(account);
    } finally {
        await sourceMutationLock.release();
    }
}

async function withOperationalSourceMutation(accountId, callback, options) {
    return withOperationalAccountMutation(accountId, callback, options);
}

async function withMailAccountLifecycleMutation(
    accountId,
    callback,
    {
        sequelizeInstance = sequelize,
        lockSequelizeInstance = null,
    } = {},
) {
    const sourceLockDb = lockSequelizeInstance
        || (sequelizeInstance === sequelize ? sourceMutationSequelize : sequelizeInstance);
    const lifecycleLock = await acquireAdvisoryLock(
        sourceLockDb,
        getMailAccountSourceMutationLockName(accountId),
    );
    try {
        return await callback();
    } finally {
        await lifecycleLock.release();
    }
}

function sendLifecycleError(res, error) {
    if (!(error instanceof MailAccountLifecycleError)) return false;
    const body = {
        code: error.code,
        error: error.message,
    };
    if (error.details) body.details = error.details;
    res.status(error.status).json(body);
    return true;
}

module.exports = {
    ACCOUNT_LIFECYCLE_CODES,
    MailAccountLifecycleError,
    assertMailAccountOperational,
    buildExistingAccountIdentityError,
    buildOperationalAccountWhere,
    buildOperationalEmailWhere,
    buildRestoreValues,
    findAccountByNormalizedEmail,
    findOperationalAccountByPk,
    findOperationalEmailByPk,
    getMailAccountSourceMutationLockName,
    isMailAccountRemoved,
    normalizeMailAccountEmail,
    removeMailAccount,
    requireCompleteConnectionInput,
    sendLifecycleError,
    withMailAccountLifecycleMutation,
    withOperationalSourceMutation,
};
