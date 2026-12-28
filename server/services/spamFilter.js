/**
 * AI Spam Filter Service
 *
 * 使用 AI 分析垃圾邮件文件夹中的邮件，自动将误判的合法邮件移动到收件箱。
 * 触发时机：每次 IMAP 同步完成后自动执行。
 */

const { isSpamFolder } = require('../utils/manualSpamDecision');
const {
    HIGH_CONFIDENCE_THRESHOLD,
    RESTORE_REVIEW_THRESHOLD,
    getPendingSpamCount,
    getStuckSpamCount,
} = require('./spamFilter/configAndQueue');
const { buildRestoreSpamLogEntry } = require('./spamFilter/persistenceAndRestore');
const { analyzeEmailWithAI } = require('./spamFilter/aiAnalyzer');
const {
    spamFilterInternal,
    processAccountSpam,
    processAllAccounts,
    processAllAccountsWithProgress,
} = require('./spamFilter/accountProcessor');

module.exports = {
    processAllAccounts,
    processAllAccountsWithProgress,
    processAccountSpam,
    analyzeEmailWithAI,
    isSpamFolder,
    getPendingSpamCount,
    getStuckSpamCount,
    buildRestoreSpamLogEntry,
    HIGH_CONFIDENCE_THRESHOLD,
    RESTORE_REVIEW_THRESHOLD,
    _internal: spamFilterInternal,
};
