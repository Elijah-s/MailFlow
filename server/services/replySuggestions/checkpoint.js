const { createHash } = require('node:crypto');

// Hash the actual draft inputs. Only the digest and the already validated draft survive a retry.
function inputIdentity(email, relatedEmails, priorReplies, source) {
    const identity = item => [item.id, item.accountId, item.from, item.subject, item.receivedAt, item.body, item.htmlBody];
    return createHash('sha256').update(JSON.stringify(['draft-v2.4', identity(email),
        relatedEmails.filter(item => String(item.id) !== String(email.id)).map(identity), priorReplies.map(identity),
        source.knowledgeBaseIds, source.updatedAt])).digest('hex');
}
function draftContextIdentity({ kbVersion = '', summary = null, similarCasesEnabled = null } = {}) {
    const summaryDigest = summary
        ? [summary.overviewZh || '', summary.keyFacts || [], summary.previousActions || [], summary.pendingItems || []]
        : null;
    return createHash('sha256').update(JSON.stringify([kbVersion, summaryDigest, similarCasesEnabled])).digest('hex');
}
function canResume(checkpoint, fingerprint, contextFingerprint) {
    const draft = checkpoint?.draft;
    if (contextFingerprint !== undefined && checkpoint?.contextFingerprint !== contextFingerprint) return false;
    return checkpoint?.version === 1 && checkpoint.fingerprint === fingerprint &&
        ['knowledge','account','mixed','no_reply'].includes(draft?.caseType) && typeof draft.replyZh === 'string' &&
        ['issues','references','conditionalReplies','mustCheck','basis','caseIds'].every(k => Array.isArray(draft[k]));
}
module.exports = {inputIdentity, draftContextIdentity, canResume};
