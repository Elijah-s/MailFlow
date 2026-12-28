const { Email, MailAccount } = require('../../models');
const { Op } = require('sequelize');
const {
    MAX_EMAILS_PER_RUN,
    SPAM_MAX_FAILURES,
    SPAM_RETRY_BACKOFF_MS,
    NON_FAILURE_DEFERRAL_REASONS,
    DEFERRED_SPAM_TTL_MS,
    MAX_DEFERRED_SPAM_PER_ACCOUNT,
    UNSUBSCRIBE_AUTOCORRECT_COOLDOWN_MS,
    deferredSpamEmailIds,
    deferSpamEmail,
    resetAutoCorrectCooldown,
    selectPendingSpamEmails,
    getPendingSpamCount,
    releaseExpiredSpamFailures,
    logDeferredSpamEmail,
    runSpamAccountOnce,
    isAccountLifecycleStop,
    refreshOperationalAccount,
    loadConfig,
    getInboxFolder,
    buildNonSpamFolderWhere,
} = require('./configAndQueue');
const {
    classifySpamAnalysis,
    buildRestoreOptions,
    recordSpamAnalysisFailure,
    persistSpamAnalysisResult,
    restoreLegitimateEmailToInbox,
} = require('./persistenceAndRestore');
const {
    isUnsubscribeOrStopContactEmail,
    shouldAutoCorrectUnsubscribeEmail,
    buildUnsubscribeHeuristicResult,
    autoCorrectPreviouslyMisclassifiedUnsubscribeEmails,
} = require('./unsubscribeHeuristics');
const {
    getProviderFailureDetails,
    isFailoverError,
    buildAnalysisPrompt,
    analyzeEmailWithAI,
} = require('./aiAnalyzer');

/**
 * Indirection so the analysis loop can be exercised without a database or provider in tests.
 */
const spamFilterInternal = {
    analyzeEmailWithAI: email => analyzeEmailWithAI(email),
    restoreLegitimateEmailToInbox: (email, inboxFolder, options, deps = {}) =>
        restoreLegitimateEmailToInbox(email, inboxFolder, options, deps),
    persistSpamAnalysisResult: (email, analysisResult, options = {}) =>
        persistSpamAnalysisResult(email, analysisResult, options),
    releaseExpiredSpamFailures: email => releaseExpiredSpamFailures(email),
    recordSpamAnalysisFailure: (email, failure) => recordSpamAnalysisFailure(email, failure),
    classifySpamAnalysis: result => classifySpamAnalysis(result),
    buildRestoreOptions: (analysisResult, account, decision) => buildRestoreOptions(analysisResult, account, decision),
    // Pure helpers and the few internals the existing suites reach through `_internal`.
    isUnsubscribeOrStopContactEmail,
    buildUnsubscribeHeuristicResult,
    isFailoverError,
    buildAnalysisPrompt,
    autoCorrectPreviouslyMisclassifiedUnsubscribeEmails,
    shouldAutoCorrectUnsubscribeEmail,
    MAX_EMAILS_PER_RUN,
    selectPendingSpamEmails,
    deferSpamEmail,
    getProviderFailureDetails,
    loadConfig,
    resetAutoCorrectCooldown,
    deferredSpamEmailIds,
    MAX_DEFERRED_SPAM_PER_ACCOUNT,
    DEFERRED_SPAM_TTL_MS,
    UNSUBSCRIBE_AUTOCORRECT_COOLDOWN_MS,
    SPAM_MAX_FAILURES,
    SPAM_RETRY_BACKOFF_MS,
};

async function processAccountSpamInternal(account, { onEmailProcessed = null } = {}) {
    console.log(`[Spam Filter] Processing account id=${account.id}`);
    const accountId = account.id;
    account = await refreshOperationalAccount(account);
    if (!account) {
        deferredSpamEmailIds.delete(String(accountId));
        console.log('[Spam Filter] Account is no longer operational, skipping');
        return { analyzed: 0, moved: 0, deferred: 0 };
    }

    // 查询未分析的垃圾邮件
    const spamEmails = await selectPendingSpamEmails(account.id);

    if (spamEmails.length === 0) {
        console.log(`[Spam Filter] No unanalyzed spam emails for account id=${account.id}`);
        return { analyzed: 0, moved: 0, deferred: 0 };
    }

    console.log(`[Spam Filter] Found ${spamEmails.length} unanalyzed spam emails`);

    let analyzedCount = 0;
    let movedCount = 0;
    let deferredCount = 0;

    // 本地模式：只更新数据库，不操作源邮箱 IMAP 服务器
    const inboxFolder = getInboxFolder(account);

    for (const email of spamEmails) {
        try {
            if (!await refreshOperationalAccount(account)) {
                console.log(`[Spam Filter] Account id=${account.id} was removed, stopping`);
                break;
            }

            // 去重检查：如果收件箱已有相同 messageId 的邮件，跳过分析
            if (email.messageId) {
                const duplicateInInbox = await Email.findOne({
                    where: {
                        id: { [Op.ne]: email.id },
                        accountId: account.id,
                        messageId: email.messageId,
                        folder: buildNonSpamFolderWhere(),
                    },
                });

                if (duplicateInInbox) {
                    console.log(`[Spam Filter] Skipping duplicate emailId=${email.id} folder=${duplicateInInbox.folder}`);
                    if (!await refreshOperationalAccount(account)) {
                        console.log(`[Spam Filter] Account id=${account.id} was removed, stopping`);
                        break;
                    }
                    const persisted = await persistSpamAnalysisResult(email, {
                        isLegitimate: false,
                        confidence: 1.0,
                        reason: `重复邮件：收件箱已存在相同邮件 (ID: ${duplicateInInbox.id})`,
                        analyzedAt: new Date().toISOString(),
                        model: 'dedup-check',
                        provider: 'system',
                    }, {
                        note: `[系统自动隐藏] 垃圾邮件 - dedup-check 命中收件箱邮件 ID ${duplicateInInbox.id}`,
                    });
                    if (persisted.skipped) continue;
                    analyzedCount++;
                    if (onEmailProcessed) {
                        onEmailProcessed({
                            id: email.id,
                            subject: email.subject,
                            sender: email.from,
                            isSpam: true,
                            isDuplicate: true,
                        });
                    }
                    continue;
                }
            }

            if (!await refreshOperationalAccount(account)) {
                console.log(`[Spam Filter] Account id=${account.id} was removed before AI analysis`);
                break;
            }

            console.log(`[Spam Filter] Analyzing emailId=${email.id}`);

            const analysisResult = await spamFilterInternal.analyzeEmailWithAI(email);

            if (analysisResult?.deferred) {
                deferredCount++;
                // Busy/disabled deferrals are not failures; they only wait for the next pass.
                if (!NON_FAILURE_DEFERRAL_REASONS.has(analysisResult.reasonCode)) {
                    await spamFilterInternal.recordSpamAnalysisFailure(email, analysisResult);
                }
                deferSpamEmail(account.id, email.id);
                logDeferredSpamEmail(email, analysisResult);
                if (onEmailProcessed) {
                    onEmailProcessed({
                        id: email.id,
                        subject: email.subject,
                        sender: email.from,
                        deferred: true,
                        reason: analysisResult.reasonCode || analysisResult.error || 'deferred',
                    });
                }
                continue;
            }

            await spamFilterInternal.releaseExpiredSpamFailures(email);

            let wasMoved = false;
            if (!await refreshOperationalAccount(account)) {
                console.log(`[Spam Filter] Account id=${account.id} was removed after AI analysis`);
                break;
            }
            const decision = spamFilterInternal.classifySpamAnalysis(analysisResult);
            if (decision.restore) {
                console.log(`[Spam Filter] Marking as inbox locally emailId=${email.id}`);
                const restoreResult = await spamFilterInternal.restoreLegitimateEmailToInbox(
                    email, inboxFolder, spamFilterInternal.buildRestoreOptions(analysisResult, account, decision),
                );
                if (!restoreResult.restored && ['already_analyzed', 'manual_spam'].includes(restoreResult.reason)) continue;
                wasMoved = restoreResult.restored === true;
                if (wasMoved) {
                    const restoredEmail = { ...(email.dataValues || email), folder: inboxFolder };
                    setImmediate(() => {
                        require('../translationPreloader').processSingleEmail(restoredEmail).catch(err => {
                            console.error('[Spam Filter] Failed to trigger translation after restore:', err?.message || err);
                        });
                    });
                }
            } else {
                const persisted = await spamFilterInternal.persistSpamAnalysisResult(email, analysisResult, {
                    note: `[系统自动隐藏] 垃圾邮件 - AI判定置信度${Math.round(analysisResult.confidence * 100)}%`,
                });
                if (persisted.skipped) continue;
            }
            analyzedCount++;
            if (wasMoved) movedCount++;

            console.log(`[Spam Filter] Result emailId=${email.id} classification=${analysisResult.isLegitimate ? 'legitimate' : 'spam'} confidence=${Math.round(analysisResult.confidence * 100)}`);

            if (onEmailProcessed) {
                onEmailProcessed({
                    id: email.id,
                    subject: email.subject,
                    sender: email.from,
                    isSpam: !analysisResult.isLegitimate,
                    confidence: analysisResult.confidence,
                    reason: analysisResult.reason,
                    wasMoved,
                });
            }

            // 添加延迟避免 API 限流
            await new Promise(resolve => setTimeout(resolve, 500));

        } catch (error) {
            if (isAccountLifecycleStop(error)) {
                console.log(`[Spam Filter] Account id=${account.id} was removed, stopping`);
                break;
            }
            console.error(`[Spam Filter] Error processing email ${email.id}:`, error.message);
            await spamFilterInternal.recordSpamAnalysisFailure(email, null);
            deferSpamEmail(account.id, email.id);
        }
    }

    const corrected = await autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account);
    movedCount += corrected.moved;

    console.log(`[Spam Filter] Completed account id=${account.id}: ${analyzedCount} analyzed, ${movedCount} moved locally, ${deferredCount} deferred`);
    return { analyzed: analyzedCount, moved: movedCount, deferred: deferredCount };
}

/**
 * 处理单个账户的垃圾邮件
 */
async function processAccountSpam(account) {
    return runSpamAccountOnce(account.id, () => processAccountSpamInternal(account));
}

/**
 * 处理单个账户的垃圾邮件（带进度回调）
 */
async function processAccountSpamWithProgress(account, onEmailProcessed) {
    return runSpamAccountOnce(
        account.id,
        () => processAccountSpamInternal(account, { onEmailProcessed }),
    );
}

/**
 * 处理所有账户的垃圾邮件（主入口）
 */
async function processAllAccounts() {
    console.log('[Spam Filter] Starting spam filter for all accounts...');

    try {
        const accounts = await MailAccount.findAll({
            where: { isActive: true, removedAt: null },
        });

        if (accounts.length === 0) {
            console.log('[Spam Filter] No active accounts found');
            return;
        }

        let totalAnalyzed = 0;
        let totalMoved = 0;
        let totalDeferred = 0;

        for (const account of accounts) {
            const result = await processAccountSpam(account);
            totalAnalyzed += result.analyzed;
            totalMoved += result.moved;
            totalDeferred += result.deferred || 0;
        }

        console.log(`[Spam Filter] ✅ All accounts processed: ${totalAnalyzed} analyzed, ${totalMoved} moved, ${totalDeferred} deferred`);
        return { analyzed: totalAnalyzed, moved: totalMoved, deferred: totalDeferred };

    } catch (error) {
        console.error('[Spam Filter] Error:', error.message);
        return { analyzed: 0, moved: 0, deferred: 0, error: error.message };
    }
}

/**
 * 处理所有账户的垃圾邮件（带进度回调）
 * @param {Function} progressCallback - 进度回调 (current, total, email) => void
 * @returns {Promise<{analyzed: number, moved: number}>}
 */
async function processAllAccountsWithProgress(progressCallback) {
    console.log('[Spam Filter] Starting spam filter with progress tracking...');

    try {
        const accounts = await MailAccount.findAll({
            where: { isActive: true, removedAt: null },
        });

        if (accounts.length === 0) {
            console.log('[Spam Filter] No active accounts found');
            return { analyzed: 0, moved: 0, deferred: 0, total: 0 };
        }

        // 计算待分析总数
        const totalPending = await getPendingSpamCount();

        if (totalPending === 0) {
            console.log('[Spam Filter] No unanalyzed spam emails');
            return { analyzed: 0, moved: 0, deferred: 0, total: 0 };
        }

        let totalAnalyzed = 0;
        let totalMoved = 0;
        let totalDeferred = 0;
        let currentProgress = 0;

        for (const account of accounts) {
            const result = await processAccountSpamWithProgress(account, (emailInfo) => {
                currentProgress++;
                if (progressCallback) {
                    progressCallback({
                        current: currentProgress,
                        total: totalPending,
                        email: emailInfo,
                    });
                }
            });
            totalAnalyzed += result.analyzed;
            totalMoved += result.moved;
            totalDeferred += result.deferred || 0;
        }

        console.log(`[Spam Filter] ✅ All accounts processed: ${totalAnalyzed} analyzed, ${totalMoved} moved, ${totalDeferred} deferred`);
        return { analyzed: totalAnalyzed, moved: totalMoved, deferred: totalDeferred, total: totalPending };

    } catch (error) {
        console.error('[Spam Filter] Error:', error.message);
        return { analyzed: 0, moved: 0, deferred: 0, total: 0, error: error.message };
    }
}

module.exports = {
    spamFilterInternal,
    processAccountSpam,
    processAllAccounts,
    processAllAccountsWithProgress,
};
