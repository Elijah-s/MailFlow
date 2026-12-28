const express = require('express');
const router = express.Router();
const {
    MailAccount,
    AuditLog,
    sequelize,
    sourceMutationSequelize,
} = require('../../models');
const commands=require('../../services/backgroundCommands');
const imapSync = require('../../services/imapSync');
const { acquireAdvisorySharedLock } = require('../../services/dbLocks');
const imapIdleService = require('../../services/imapIdleService');
const { authMiddleware } = require('../../middleware/auth');
const {
    requirePermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
const {
    assertSafeHost,
    getSafeAllowLoopback,
} = require('../../utils/ssrfGuard');
const emailSender = require('../../services/emailSender');
const {
    ACCOUNT_LIFECYCLE_CODES,
    MailAccountLifecycleError,
    assertMailAccountOperational,
    buildExistingAccountIdentityError,
    buildRestoreValues,
    findAccountByNormalizedEmail,
    getMailAccountSourceMutationLockName,
    normalizeMailAccountEmail,
    removeMailAccount,
    requireCompleteConnectionInput,
    sendLifecycleError,
    withMailAccountLifecycleMutation,
} = require('../../services/mailAccountLifecycleService');
const {
    buildAccountExternalCode,
    deriveExternalCodeFromEmail,
    getLegacyExternalCodeByAccountId,
    normalizeExternalCode,
} = require('../../utils/externalAccounts');
const {
    INVALID_AI_REPLY_SIGNATURE_CODE,
    normalizeAiReplySignatureName,
    serializeMailAccount,
} = require('../../services/mailAccountPresentationService');
function getUniqueConstraintName(error) {
    return error?.parent?.constraint || error?.original?.constraint || null;
}

async function buildAccountExternalCodeMetadata(accounts) {
    const { ExternalApiKey, ExternalApiLog } = require('../../models');

    return Promise.all(accounts.map(async (account) => {
        const legacyExternalCode = getLegacyExternalCodeByAccountId(account.id);
        const [apiKeyCount, apiLogCount] = await Promise.all([
            ExternalApiKey.count({ where: { accountId: account.id } }),
            ExternalApiLog.count({ where: { accountId: account.id } }),
        ]);

        const externalCodeLocked = Boolean(legacyExternalCode) || apiKeyCount > 0 || apiLogCount > 0;
        const externalCode = account.externalCode || legacyExternalCode || deriveExternalCodeFromEmail(account.email);

        return serializeMailAccount(account, {
            externalCode,
            externalCodeLocked,
            externalCodeLegacy: Boolean(legacyExternalCode),
        });
    }));
}

const MAIL_ACCOUNT_CONNECTION_FIELDS = Object.freeze([
    'email',
    'imapHost',
    'imapPort',
    'smtpHost',
    'smtpPort',
    'username',
    'isActive',
]);

function readAccountValue(account, field) {
    if (typeof account?.get === 'function') return account.get(field);
    return account?.[field];
}

function didMailAccountConnectionChange(account, updateData, passwordProvided) {
    if (passwordProvided) return true;
    return MAIL_ACCOUNT_CONNECTION_FIELDS.some(field => (
        !Object.is(readAccountValue(account, field), updateData[field])
    ));
}

function serializeAccountResponse(account) {
    const legacyExternalCode = getLegacyExternalCodeByAccountId(account.id);
    return serializeMailAccount(account, {
        externalCode: account.externalCode || legacyExternalCode || deriveExternalCodeFromEmail(account.email),
        externalCodeLegacy: Boolean(legacyExternalCode),
    });
}

function buildSignatureAuditRecord(req, accountId, previousValue, nextValue) {
    return {
        action: 'mail_account_ai_reply_signature_updated',
        userId: Number.isFinite(Number(req.user?.id)) ? Number(req.user.id) : null,
        username: req.user?.username || null,
        ipAddress: req.ip || null,
        userAgent: req.headers?.['user-agent']?.substring(0, 255) || null,
        details: {
            previousAiReplySignatureName: previousValue,
            nextAiReplySignatureName: nextValue,
        },
        success: true,
        resource: 'mail_account',
        resourceId: Number(accountId),
    };
}

function sendAccountRequestError(res, error) {
    if (error?.code === INVALID_AI_REPLY_SIGNATURE_CODE) {
        res.status(400).json({ code: error.code, error: error.message });
        return true;
    }
    if (Number.isFinite(error?.statusCode)) {
        res.status(error.statusCode).json({ code: error.code, error: error.message });
        return true;
    }
    return false;
}

// Get all mail accounts (requires email:view)
router.get('/accounts', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        const accounts = await MailAccount.findAll({
            where: { removedAt: null },
            attributes: ['id', 'email', 'imapHost', 'imapPort', 'smtpHost', 'smtpPort', 'username', 'isActive', 'folders', 'externalCode', 'aiReplySignatureName'],
            order: [['createdAt', 'DESC']],
        });
        const hydratedAccounts = await buildAccountExternalCodeMetadata(accounts);
        res.json(hydratedAccounts);
    } catch (error) {
        console.error('[API] Get accounts error:', error);
        res.status(500).json({ error: 'Failed to fetch accounts' });
    }
});

// Add new mail account (Admin only)
router.post('/accounts', authMiddleware, requirePermission(PERMISSIONS.MAIL_ACCOUNT_MANAGE), async (req, res) => {
    try {
        const {
            email,
            imapHost,
            imapPort,
            smtpHost,
            smtpPort,
            username,
            password,
            isActive,
            externalCode,
            aiReplySignatureName,
            restore,
        } = req.body;
        requireCompleteConnectionInput({ email, imapHost, smtpHost, username, password });
        const allowLoopback = getSafeAllowLoopback();
        try {
            await assertSafeHost(imapHost, { allowLoopback });
            await assertSafeHost(smtpHost, { allowLoopback });
        } catch (err) {
            return res.status(400).json({ error: `无效或不允许的邮件服务器地址: ${err.message}` });
        }
        const normalizedEmail = normalizeMailAccountEmail(email);
        const hasSignatureInput = Object.prototype.hasOwnProperty.call(req.body, 'aiReplySignatureName');
        const normalizedSignature = hasSignatureInput
            ? normalizeAiReplySignatureName(aiReplySignatureName)
            : null;
        let restored = false;
        let account = null;
        const requestedExternalCode = normalizeExternalCode(externalCode);
        const maxCreateAttempts = requestedExternalCode ? 1 : 3;

        const restoreAccount = accountId => withMailAccountLifecycleMutation(accountId, async () => (
            sequelize.transaction(async transaction => {
                const existingAccount = await MailAccount.findByPk(accountId, {
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                });
                if (
                    !existingAccount
                    || normalizeMailAccountEmail(existingAccount.email) !== normalizedEmail
                ) {
                    throw new MailAccountLifecycleError(
                        ACCOUNT_LIFECYCLE_CODES.NOT_FOUND,
                        '待恢复的邮箱账号不存在',
                        404,
                    );
                }
                if (!existingAccount.removedAt) {
                    throw buildExistingAccountIdentityError(existingAccount);
                }

                const previousSignature = existingAccount.aiReplySignatureName ?? null;
                const restoreValues = buildRestoreValues({
                    email: normalizedEmail,
                    imapHost,
                    imapPort,
                    smtpHost,
                    smtpPort,
                    username,
                    password,
                    isActive,
                    externalCode,
                }, existingAccount);
                if (hasSignatureInput) {
                    restoreValues.aiReplySignatureName = normalizedSignature;
                }
                await existingAccount.update(restoreValues, { transaction });
                const nextSignature = hasSignatureInput ? normalizedSignature : previousSignature;
                if (previousSignature !== nextSignature) {
                    await AuditLog.create(
                        buildSignatureAuditRecord(req, existingAccount.id, previousSignature, nextSignature),
                        { transaction },
                    );
                }
                if (commands.web()) await commands.submit('account',{accountId:existingAccount.id},req.user.id,null,transaction);
                return existingAccount;
            })
        ));

        for (let attempt = 1; attempt <= maxCreateAttempts; attempt += 1) {
            try {
                const transactionResult = await sequelize.transaction(async (transaction) => {
                    const existingAccount = await findAccountByNormalizedEmail(normalizedEmail, {
                        transaction,
                        lock: transaction.LOCK.UPDATE,
                    });
                    if (existingAccount) {
                        if (!existingAccount.removedAt || !restore) {
                            throw buildExistingAccountIdentityError(existingAccount);
                        }
                        return { restoreAccountId: existingAccount.id };
                    }

                    const createdAccount = await MailAccount.create({
                        email: normalizedEmail,
                        imapHost,
                        imapPort: imapPort || 993,
                        smtpHost,
                        smtpPort: smtpPort || 465,
                        username,
                        password, // Encrypted by model setter (AES-256-GCM)
                        isActive: isActive !== undefined ? isActive : true,
                        aiReplySignatureName: normalizedSignature,
                    }, { transaction });

                    const resolvedExternalCode = await buildAccountExternalCode({
                        accountId: createdAccount.id,
                        email: normalizedEmail,
                        requestedCode: externalCode,
                        excludeAccountId: createdAccount.id,
                        findAccountByCode: (candidate) => MailAccount.findOne({
                            where: { externalCode: candidate },
                            transaction,
                        }),
                    });

                    await createdAccount.update({ externalCode: resolvedExternalCode }, { transaction });
                    if (normalizedSignature !== null) {
                        await AuditLog.create(
                            buildSignatureAuditRecord(req, createdAccount.id, null, normalizedSignature),
                            { transaction },
                        );
                    }
                    if (commands.web()) await commands.submit('account',{accountId:createdAccount.id},req.user.id,null,transaction);
                    return createdAccount;
                });
                if (transactionResult?.restoreAccountId) {
                    account = await restoreAccount(transactionResult.restoreAccountId);
                    restored = true;
                } else {
                    account = transactionResult;
                }
                break;
            } catch (error) {
                const isDerivedCodeRace = !requestedExternalCode
                    && getUniqueConstraintName(error) === 'mail_account_normalized_external_code_unique_idx';
                if (!isDerivedCodeRace || attempt === maxCreateAttempts) throw error;
            }
        }

        if (!account) {
            throw new Error('Mail account creation completed without an account');
        }

        if (!commands.web()) await imapIdleService.syncAccount(account);

        console.log(`[API] ${restored ? 'Restored' : 'Created'} mail account id=${account.id}`);
        res.json({ success: true, restored, account: serializeAccountResponse(account) });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAccountRequestError(res, error)) return;
        console.error('[API] Create account error:', error);
        const constraint = getUniqueConstraintName(error);
        if (
            constraint === 'mail_account_normalized_email_unique_idx'
            || constraint === 'mail_account_email_unique_idx'
        ) {
            try {
                const winner = await findAccountByNormalizedEmail(req.body?.email);
                if (winner && sendLifecycleError(res, buildExistingAccountIdentityError(winner))) {
                    return;
                }
            } catch (lookupError) {
                console.error('[API] Failed to classify account identity race:', lookupError);
            }
            return res.status(409).json({
                code: ACCOUNT_LIFECYCLE_CODES.ALREADY_EXISTS,
                error: '该邮箱已存在，请刷新后重试',
            });
        }
        if (
            constraint === 'mail_account_normalized_external_code_unique_idx'
            || constraint === 'mail_account_external_code_unique_idx'
        ) {
            return res.status(409).json({
                code: ACCOUNT_LIFECYCLE_CODES.EXTERNAL_CODE_CONFLICT,
                error: '该业务线代码已被其他邮箱使用',
            });
        }
        if (error?.message?.includes('externalCode')) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: 'Failed to create account' });
    }
});

// Update mail account (Admin only)
router.put('/accounts/:id', authMiddleware, requirePermission(PERMISSIONS.MAIL_ACCOUNT_MANAGE), async (req, res) => {
    try {
        const { ExternalApiKey, ExternalApiLog } = require('../../models');
        const {
            email,
            imapHost,
            imapPort,
            smtpHost,
            smtpPort,
            username,
            password,
            isActive,
            externalCode,
            aiReplySignatureName,
        } = req.body;
        const hasSignatureInput = Object.prototype.hasOwnProperty.call(req.body, 'aiReplySignatureName');
        const normalizedSignature = hasSignatureInput
            ? normalizeAiReplySignatureName(aiReplySignatureName)
            : null;
        const allowLoopback = getSafeAllowLoopback();

        let connectionChanged = false;
        const account = await withMailAccountLifecycleMutation(req.params.id, async () => {
            const updatedAccount = await sequelize.transaction(async (transaction) => {
                const lockedAccount = await MailAccount.findByPk(req.params.id, {
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                });
                assertMailAccountOperational(lockedAccount);

                try {
                    if (imapHost && imapHost !== readAccountValue(lockedAccount, 'imapHost')) {
                        await assertSafeHost(imapHost, { allowLoopback });
                    }
                    if (smtpHost && smtpHost !== readAccountValue(lockedAccount, 'smtpHost')) {
                        await assertSafeHost(smtpHost, { allowLoopback });
                    }
                } catch (err) {
                    const hostError = new Error(`无效或不允许的邮件服务器地址: ${err.message}`);
                    hostError.statusCode = 400;
                    throw hostError;
                }

                const updateData = {
                    email: normalizeMailAccountEmail(email),
                    imapHost,
                    imapPort,
                    smtpHost,
                    smtpPort,
                    username,
                    isActive,
                };

                if (password) {
                    updateData.password = password;
                }
                if (hasSignatureInput) {
                    updateData.aiReplySignatureName = normalizedSignature;
                }

                const legacyExternalCode = getLegacyExternalCodeByAccountId(lockedAccount.id);
                const requestedExternalCode = normalizeExternalCode(externalCode);
                const currentExternalCode = lockedAccount.externalCode
                    || legacyExternalCode
                    || deriveExternalCodeFromEmail(lockedAccount.email);

                if (legacyExternalCode) {
                    updateData.externalCode = legacyExternalCode;
                    if (requestedExternalCode && requestedExternalCode !== legacyExternalCode) {
                        const error = new Error(`Legacy account externalCode is fixed to ${legacyExternalCode}`);
                        error.statusCode = 400;
                        throw error;
                    }
                } else {
                    const nextExternalCode = await buildAccountExternalCode({
                        accountId: lockedAccount.id,
                        email: email || lockedAccount.email,
                        requestedCode: requestedExternalCode || currentExternalCode,
                        excludeAccountId: lockedAccount.id,
                        findAccountByCode: (candidate) => MailAccount.findOne({
                            where: { externalCode: candidate },
                            transaction,
                        }),
                    });

                    if (nextExternalCode !== currentExternalCode) {
                        const [apiKeyCount, apiLogCount] = await Promise.all([
                            ExternalApiKey.count({ where: { accountId: lockedAccount.id }, transaction }),
                            ExternalApiLog.count({ where: { accountId: lockedAccount.id }, transaction }),
                        ]);

                        if (apiKeyCount > 0 || apiLogCount > 0) {
                            const error = new Error('externalCode is locked after external API usage');
                            error.statusCode = 400;
                            throw error;
                        }
                    }

                    updateData.externalCode = nextExternalCode;
                }

                connectionChanged = didMailAccountConnectionChange(lockedAccount, updateData, Boolean(password));
                const previousSignature = lockedAccount.aiReplySignatureName ?? null;
                await lockedAccount.update(updateData, { transaction });
                const nextSignature = hasSignatureInput ? normalizedSignature : previousSignature;
                if (previousSignature !== nextSignature) {
                    await AuditLog.create(
                        buildSignatureAuditRecord(req, lockedAccount.id, previousSignature, nextSignature),
                        { transaction },
                    );
                }
                if (connectionChanged && commands.web()) await commands.submit('account',{accountId:lockedAccount.id},req.user.id,null,transaction);
                return lockedAccount;
            });

            if (connectionChanged) {
                if (!commands.web()) imapIdleService.removeAccount(updatedAccount.id);
                emailSender.evictPooledTransporter(updatedAccount.id);
            }
            return updatedAccount;
        });

        if (connectionChanged) {
            if (!commands.web()) await imapIdleService.syncAccount(account);
        }

        console.log(`[API] Updated mail account id=${account.id}`);
        res.json({ success: true, account: serializeAccountResponse(account) });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAccountRequestError(res, error)) return;
        console.error('[API] Update account error:', error);
        const constraint = getUniqueConstraintName(error);
        if (
            constraint === 'mail_account_normalized_email_unique_idx'
            || constraint === 'mail_account_email_unique_idx'
        ) {
            return res.status(409).json({
                code: ACCOUNT_LIFECYCLE_CODES.ALREADY_EXISTS,
                error: '该邮箱已被其他账号使用',
            });
        }
        if (
            constraint === 'mail_account_normalized_external_code_unique_idx'
            || constraint === 'mail_account_external_code_unique_idx'
        ) {
            return res.status(409).json({
                code: ACCOUNT_LIFECYCLE_CODES.EXTERNAL_CODE_CONFLICT,
                error: '该业务线代码已被其他邮箱使用',
            });
        }
        if (error?.message?.includes('externalCode')) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: 'Failed to update account' });
    }
});

// Test mail account connectivity (IMAP and SMTP) (Admin only)
router.post('/accounts/test', authMiddleware, requirePermission(PERMISSIONS.MAIL_ACCOUNT_MANAGE), async (req, res) => {
    let sourceMutationLock = null;
    try {
        const isProduction = process.env.NODE_ENV === 'production';
        const allowLoopback = getSafeAllowLoopback();
        const { accountId, imapHost, imapPort, smtpHost, smtpPort, username, password } = req.body;

        let testImapHost = imapHost;
        let testImapPort = imapPort;
        let testSmtpHost = smtpHost;
        let testSmtpPort = smtpPort;
        let testUsername = username;
        let testPassword = password;

        if (accountId) {
            sourceMutationLock = await acquireAdvisorySharedLock(
                sourceMutationSequelize,
                getMailAccountSourceMutationLockName(accountId),
            );
            const account = await MailAccount.findByPk(accountId);
            assertMailAccountOperational(account);

            testImapHost = account.imapHost;
            testImapPort = account.imapPort;
            testSmtpHost = account.smtpHost;
            testSmtpPort = account.smtpPort;
            testUsername = account.username;
            testPassword = account.password;
        } else if (isProduction) {
            return res.status(400).json({
                error: '生产环境禁止传入任意主机进行测试',
                details: '请先保存账号配置，再使用 accountId 进行连通性测试',
            });
        }

        // Validate required fields
        if (!testImapHost || !testImapPort || !testUsername || !testPassword) {
            return res.status(400).json({
                error: '缺少必填字段',
                details: 'IMAP主机、端口、用户名和密码为必填项'
            });
        }

        // SSRF guard (minimum): block metadata/link-local/loopback by default
        try {
            await assertSafeHost(testImapHost, { allowLoopback });
            if (testSmtpHost) {
                await assertSafeHost(testSmtpHost, { allowLoopback });
            }
        } catch (e) {
            return res.status(400).json({
                error: '目标地址不被允许',
                details: e.message,
            });
        }

        const results = {
            imap: { success: false, message: '', tested: false },
            smtp: { success: false, message: '', tested: false }
        };

        // Test IMAP connection
        console.log(`[API] Testing IMAP connection to ${testImapHost}:${testImapPort}...`);
        try {
            const imaps = require('imap-simple');
            const { identifyImapClient, verifyInboxAccess } = require('../../services/imapClientIdentity');
            // TLS Configuration: Set to 'false' in production for strict certificate validation
            const ALLOW_SELF_SIGNED_CERTS = process.env.NODE_ENV !== 'production' && process.env.ALLOW_SELF_SIGNED_CERTS === 'true';
            const imapConfig = {
                imap: {
                    user: testUsername,
                    password: testPassword,
                    host: testImapHost,
                    port: parseInt(testImapPort) || 993,
                    tls: true,
                    tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                    authTimeout: 15000,
                }
            };

            const connection = await imaps.connect(imapConfig);

            // Add error handler
            connection.on('error', (err) => {
                console.error('[API] IMAP test connection error:', err.message);
            });
            if (connection.imap) {
                connection.imap.on('error', (err) => {
                    console.error('[API] IMAP test underlying error:', err.message);
                });
            }

            try {
                await identifyImapClient(connection, testImapHost);
                await verifyInboxAccess(connection);
            } finally {
                connection.end();
            }

            results.imap.success = true;
            results.imap.message = 'IMAP连接成功';
            results.imap.tested = true;
            console.log('[API] ✅ IMAP connection test passed');
        } catch (imapError) {
            results.imap.success = false;
            results.imap.message = `IMAP连接失败: ${imapError.message}`;
            results.imap.tested = true;
            console.error('[API] ❌ IMAP connection test failed:', imapError.message);
        }

        // Test SMTP connection (if provided)
        if (testSmtpHost && testSmtpPort) {
            console.log(`[API] Testing SMTP connection to ${testSmtpHost}:${testSmtpPort}...`);
            try {
                const nodemailer = require('nodemailer');
                const ALLOW_SELF_SIGNED_CERTS = process.env.NODE_ENV !== 'production' && process.env.ALLOW_SELF_SIGNED_CERTS === 'true';
                const transporter = nodemailer.createTransport({
                    host: testSmtpHost,
                    port: parseInt(testSmtpPort) || 465,
                    secure: parseInt(testSmtpPort) === 465, // true for 465, false for other ports
                    auth: {
                        user: testUsername,
                        pass: testPassword
                    },
                    tls: {
                        rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS
                    }
                });

                // Verify connection
                await transporter.verify();

                results.smtp.success = true;
                results.smtp.message = 'SMTP连接成功';
                results.smtp.tested = true;
                console.log('[API] ✅ SMTP connection test passed');
            } catch (smtpError) {
                results.smtp.success = false;
                results.smtp.message = `SMTP连接失败: ${smtpError.message}`;
                results.smtp.tested = true;
                console.error('[API] ❌ SMTP connection test failed:', smtpError.message);
            }
        }

        // Determine overall success
        const overallSuccess = results.imap.success && (!results.smtp.tested || results.smtp.success);

        console.log(`[API] Account test completed - IMAP: ${results.imap.success}, SMTP: ${results.smtp.tested ? results.smtp.success : 'N/A'}`);

        res.json({
            success: overallSuccess,
            results,
            message: overallSuccess ? '邮箱配置测试通过' : '邮箱配置测试失败，请检查配置信息'
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[API] Account test error:', error);
        res.status(500).json({
            error: '测试过程中发生错误',
            details: error.message
        });
    } finally {
        await sourceMutationLock?.release();
    }
});

// Delete mail account (Admin only)
router.delete('/accounts/:id', authMiddleware, requirePermission(PERMISSIONS.MAIL_ACCOUNT_MANAGE), async (req, res) => {
    try {
        const result = await removeMailAccount({
            accountId: req.params.id,
            actorUserId: req.user?.id || null,
            beforeCommit: commands.web() ? (accountId,transaction)=>commands.submit('account',{accountId},req.user.id,null,transaction) : null,
            afterCommit: async removedAccount => {
                if (!commands.web()) {
                    imapIdleService.removeAccount(removedAccount.accountId);
                    imapSync.removeAccount(removedAccount.accountId);
                }
                emailSender.evictPooledTransporter(removedAccount.accountId);
            },
        });

        console.log(`[API] Removed mail account integration id=${result.accountId}`);
        res.json({
            success: true,
            state: 'removed',
            alreadyRemoved: result.alreadyRemoved,
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[API] Delete account error:', error);
        res.status(500).json({ error: '解除邮箱接入失败' });
    }
});
module.exports = router;