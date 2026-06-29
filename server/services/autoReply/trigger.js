const config = require('./config');
const queue = require('./queue');

function shouldAutoReplyTrigger(email) {
    const current = config.loadConfig();
    if (!current.enabled || current.killSwitch) return false;
    if (email.direction && email.direction !== 'incoming') return false;
    return true;
}

async function enqueueNewEmail(email) {
    if (!shouldAutoReplyTrigger(email)) return null;
    return queue.enqueueEmail(email.id, {
        triggerType: 'auto',
        priority: 100,
        metadata: { source: 'imap_sync' },
    });
}

module.exports = {
    shouldAutoReplyTrigger,
    enqueueNewEmail,
};
