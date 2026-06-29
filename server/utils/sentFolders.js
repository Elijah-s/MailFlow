const SENT_FOLDERS = Object.freeze([
    '已发送',
    'Sent',
    'Sent Mail',
    'Sent Items',
    '[Gmail]/Sent Mail',
]);

const SENT_FOLDER_SET = new Set(SENT_FOLDERS.map(folder => normalizeFolderName(folder)));

function normalizeFolderName(folder) {
    return String(folder || '').trim().toLowerCase();
}

function isSentFolder(folder) {
    return SENT_FOLDER_SET.has(normalizeFolderName(folder));
}

module.exports = {
    SENT_FOLDERS,
    isSentFolder,
    normalizeFolderName,
};
