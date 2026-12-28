const { Email } = require('../../models');
const { Op } = require('sequelize');
const {
    automaticSpamEligibility,
    buildSpamFolderWhere,
    isSpamFolder,
} = require('../../utils/manualSpamDecision');
const {
    UNSUBSCRIBE_AUTOCORRECT_COOLDOWN_MS,
    UNSUBSCRIBE_AUTOCORRECT_EMAIL_ATTRIBUTES,
    lastUnsubscribeAutoCorrectAt,
    isAccountLifecycleStop,
    refreshOperationalAccount,
    getInboxFolder,
} = require('./configAndQueue');
const { restoreLegitimateEmailToInbox } = require('./persistenceAndRestore');

function isUnsubscribeOrStopContactEmail(email) {
    const subject = String(email?.subject || '').toLowerCase();
    const from = String(email?.from || '').toLowerCase();
    // Only inspect the beginning of the body/preview to reduce false positives from footer "unsubscribe" links.
    const bodyHead = String(email?.body || email?.preview || '').slice(0, 300).toLowerCase();
    const text = `${subject}\n${from}\n${bodyHead}`;

    const subjectOnlyPatterns = [
        /^\s*unsubscribe\s*$/,
        /^\s*退订\s*$/,
        /^\s*取消订阅\s*$/,
    ];

    if (subjectOnlyPatterns.some((re) => re.test(subject))) return true;

    // Common unsubscribe / stop-contact intents. These are treated as legitimate user requests.
    const patterns = [
        /\bopt\s*out\b/,
        /\bremove me\b/,
        /\bdo not email\b/,
        /\bdon't email\b/,
        /\bstop (emailing|contacting|sending)\b/,
        /please don'?t email/i,
        /退订/,
        /取消订阅/,
        /停止(发送|联系|邮件)/,
        /不要(再)?(发|发送|联系|邮件)/,
    ];

    return patterns.some((re) => re.test(text));
}

function shouldAutoCorrectUnsubscribeEmail(email) {
    if (!email) return false;
    if (!isUnsubscribeOrStopContactEmail(email)) return false;
    if (!isSpamFolder(String(email.folder || ''))) return false;

    const result = email.spamAnalysisResult || {};
    const wasAutoClosedAsSpam = email.category === 'spam' && email.status === 'resolved' && email.handlingStatus === 'on_hold';

    // Already handled by the deterministic rule.
    if (result.model === 'heuristic-unsubscribe' || result.provider === 'system') return false;

    // If it was auto-closed as spam, we should definitely correct it.
    if (wasAutoClosedAsSpam) return true;

    // Otherwise, correct if AI previously decided it's spam.
    if (email.spamAnalyzed === true && result.isLegitimate === false) return true;

    return false;
}

function buildUnsubscribeHeuristicResult() {
    return {
        isLegitimate: true,
        confidence: 0.99,
        reason: '用户退订/停止联系请求（规则命中，视为合法诉求）',
        analyzedAt: new Date().toISOString(),
        model: 'heuristic-unsubscribe',
        provider: 'system',
    };
}

async function autoCorrectPreviouslyMisclassifiedUnsubscribeEmails(account, options = {}) {
    account = await refreshOperationalAccount(account);
    if (!account) return { moved: 0 };

    const accountKey = String(account.id);
    const nowMs = Date.now();
    const lastRunAt = lastUnsubscribeAutoCorrectAt.get(accountKey) || 0;
    if (!options.force && lastRunAt > 0 && nowMs - lastRunAt < UNSUBSCRIBE_AUTOCORRECT_COOLDOWN_MS) {
        return { moved: 0 };
    }
    lastUnsubscribeAutoCorrectAt.set(accountKey, nowMs);

    const inboxFolder = getInboxFolder(account);

    const candidates = await Email.findAll({
        where: {
            accountId: account.id,
            folder: buildSpamFolderWhere(),
            spamAnalyzed: true,
            [Op.and]: [automaticSpamEligibility()],
        },
        attributes: UNSUBSCRIBE_AUTOCORRECT_EMAIL_ATTRIBUTES,
        order: [['receivedAt', 'DESC']],
        limit: 200,
    });

    if (!candidates.length) return { moved: 0 };

    let moved = 0;

    for (const email of candidates) {
        try {
            if (!shouldAutoCorrectUnsubscribeEmail(email)) continue;

            console.log(`[Spam Filter] Auto-correcting unsubscribe emailId=${email.id}`);

            if (!await refreshOperationalAccount(account)) break;
            const restoreResult = await restoreLegitimateEmailToInbox(email, inboxFolder, {
                note: '[系统恢复] 垃圾邮件中的退订/停止联系请求被识别为合法诉求，恢复工单可见状态',
                emailPatch: {
                    spamAnalyzed: true,
                    spamAnalysisResult: buildUnsubscribeHeuristicResult(),
                },
                restoredCategory: 'unsubscribe',
                processingSource: 'unsubscribe_auto_correct',
                ticketCategory: 'unsubscribe',
            });

            if (restoreResult?.restored) {
                moved++;
                console.log(`[Spam Filter] ✅ Corrected: moved to ${inboxFolder}`);
            }
        } catch (error) {
            if (isAccountLifecycleStop(error)) break;
            console.error(`[Spam Filter] Error correcting email ${email.id}:`, error.message);
        }
    }

    return { moved };
}

module.exports = {
    isUnsubscribeOrStopContactEmail,
    shouldAutoCorrectUnsubscribeEmail,
    buildUnsubscribeHeuristicResult,
    autoCorrectPreviouslyMisclassifiedUnsubscribeEmails,
};
