'use strict';



let _translationPreloader = null;

function getTranslationPreloader() {
    if (!_translationPreloader) _translationPreloader = require('../translationPreloader');
    return _translationPreloader;
}

let _threadSummaryPreloader = null;

function getThreadSummaryPreloader() {
    if (!_threadSummaryPreloader) _threadSummaryPreloader = require('../threadSummaryPreloader');
    return _threadSummaryPreloader;
}

function attachAsyncErrorHandler(result, message) {
    if (result && typeof result.catch === 'function') {
        result.catch(err => {
            console.error(message, err.message);
        });
    }
}

function processIncomingEmailAutomations(newEmail, from, deps = {}) {
    const scheduler = deps.scheduler || setImmediate;
    const loadTranslationPreloader = deps.getTranslationPreloader || getTranslationPreloader;
    const loadThreadSummaryPreloader = deps.getThreadSummaryPreloader || getThreadSummaryPreloader;
    const loadDisputeService = deps.getDisputeService || (() => require('../disputeService'));

    scheduler(() => {
        try {
            const result = loadTranslationPreloader().processSingleEmail(newEmail);
            attachAsyncErrorHandler(result, '[IMAP Sync] Real-time translation trigger error:');
        } catch (err) {
            console.error('[IMAP Sync] Real-time translation trigger error:', err.message);
        }
    });

    scheduler(() => {
        try {
            const result = loadThreadSummaryPreloader().enqueueSingleEmail(newEmail);
            attachAsyncErrorHandler(result, '[IMAP Sync] Real-time thread summary preload error:');
        } catch (err) {
            console.error('[IMAP Sync] Real-time thread summary preload error:', err.message);
        }
    });

    if (newEmail.direction !== 'incoming') return;

    const disputeService = loadDisputeService();
    const disputeAccount = deps.account || newEmail.MailAccount || null;
    const disputeConfigured = !disputeAccount
        || typeof disputeService.getDisputeConfigStatus !== 'function'
        || disputeService.getDisputeConfigStatus(disputeAccount).configured;
    if (disputeConfigured) {
        disputeService.queueDisputeCheck(newEmail.id, from, disputeAccount ? { account: disputeAccount } : {});
    }


    const suggestionsEnabled = deps.suggestionsEnabled || require('../replySuggestions/config').isAutoEnqueueEnabled;
    if (suggestionsEnabled()) {
        scheduler(() => {
            try {
                const suggestions = deps.getReplySuggestions ? deps.getReplySuggestions() : require('../replySuggestions/enqueue');
                attachAsyncErrorHandler(suggestions.enqueueForEmail(newEmail), '[IMAP Sync] Reply suggestion enqueue error:');
            } catch (err) {
                console.error('[IMAP Sync] Reply suggestion trigger error:', err.message);
            }
        });
    }

}

module.exports = {
    processIncomingEmailAutomations,
};
