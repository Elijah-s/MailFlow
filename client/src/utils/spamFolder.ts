// Spam-folder vocabulary shared by folder presentation and spam-log labels.
// Keep in sync with SPAM_FOLDER_KEYWORDS in server/utils/manualSpamDecision.js.
const SPAM_FOLDER_KEYWORDS = ['垃圾', 'spam', 'junk', '广告', 'bulk', 'quarantine'] as const;

export const isSpamFolderName = (folderName: string | null | undefined): boolean => {
    const lower = String(folderName ?? '').toLowerCase();
    return SPAM_FOLDER_KEYWORDS.some(keyword => lower.includes(keyword));
};
