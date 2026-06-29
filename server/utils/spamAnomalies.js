const { isSpamAutoHidden } = require('./spamRestoreState');

const SPAM_FOLDERS = ['垃圾邮件', 'Junk', 'Spam'];
const INBOX_FOLDERS = ['INBOX', '收件箱'];

function isSpamFolder(folder) {
    return SPAM_FOLDERS.includes(String(folder || ''));
}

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
    SPAM_FOLDERS,
    INBOX_FOLDERS,
    isSpamFolder,
    isInboxFolder,
    isAiLegitimate,
    isSpamMarked,
    isLegitSpamFolderEmail,
    isSpamMarkedInboxEmail,
};
