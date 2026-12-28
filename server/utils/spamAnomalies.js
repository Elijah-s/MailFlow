const { isSpamAutoHidden } = require('./spamRestoreState');
const { isSpamFolder } = require('./manualSpamDecision');

const INBOX_FOLDERS = ['INBOX', '收件箱'];

function isInboxFolder(folder) {
    return INBOX_FOLDERS.includes(String(folder || ''));
}

function isAiLegitimate(email) {
    return String(email?.spamAnalysisResult?.isLegitimate || '') === 'true'
        || email?.spamAnalysisResult?.isLegitimate === true;
}

function isSpamMarked(email) {
    return isSpamAutoHidden(email);
}

function isLegitSpamFolderEmail(email) {
    return isSpamFolder(email?.folder) && isAiLegitimate(email);
}

function isSpamMarkedInboxEmail(email) {
    return isInboxFolder(email?.folder) && isSpamMarked(email);
}

module.exports = {
    isAiLegitimate,
    isLegitSpamFolderEmail,
    isSpamMarkedInboxEmail,
};
