function extractDedupTargetEmailId(reason) {
    const text = String(reason || '');
    const match = text.match(/\(ID:\s*(\d+)\)/i);
    return match ? Number.parseInt(match[1], 10) : null;
}

function isSelfDedupFalsePositive(email) {
    const model = String(email?.spamAnalysisResult?.model || '');
    if (model !== 'dedup-check') return false;

    const targetId = extractDedupTargetEmailId(email?.spamAnalysisResult?.reason);
    return Number.isFinite(targetId) && Number(targetId) === Number(email?.id);
}

module.exports = {
    extractDedupTargetEmailId,
    isSelfDedupFalsePositive,
};
