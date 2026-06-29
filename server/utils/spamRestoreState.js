const { isHandledByReplyProcess } = require('./replyProcessing');

function isSpamAutoHidden(email) {
    return email?.category === 'spam' && email?.handlingStatus === 'on_hold';
}

function isHandledSupportState(email) {
    return !isSpamAutoHidden(email) && isHandledByReplyProcess(email);
}

function buildRestoreFromSpamPatch(email, {
    inboxFolder,
    restoredCategory = null,
} = {}) {
    const patch = {
        folder: inboxFolder || 'INBOX',
    };

    if (isSpamAutoHidden(email)) {
        patch.category = restoredCategory;
        patch.handlingStatus = null;
        patch.isReplied = false;
        patch.status = 'pending';
        return patch;
    }

    if (isHandledSupportState(email)) {
        if (email.category === 'spam') patch.category = restoredCategory;
        if (!email.isReplied) patch.isReplied = true;
        if (email.status !== 'resolved') patch.status = 'resolved';
        return patch;
    }

    if (email.category === 'spam') patch.category = restoredCategory;
    if (email.handlingStatus === 'on_hold') patch.handlingStatus = null;
    if (email.isReplied) patch.isReplied = false;
    if (email.status !== 'pending') patch.status = 'pending';
    return patch;
}

function shouldApplyRestoredCategoryToTickets(email, restoreResult) {
    if (isSpamAutoHidden(email)) return true;
    return Number(restoreResult?.created || 0) > 0;
}

module.exports = {
    isSpamAutoHidden,
    isHandledSupportState,
    buildRestoreFromSpamPatch,
    shouldApplyRestoredCategoryToTickets,
};
