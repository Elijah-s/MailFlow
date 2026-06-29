function normalize(text) {
    return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function verify(evidence, knowledgeBaseText) {
    if (!Array.isArray(evidence) || evidence.length === 0) {
        return { passed: false, reason: 'no_evidence_provided', details: [] };
    }

    const normalizedKB = normalize(knowledgeBaseText);
    const details = [];
    let allPassed = true;

    for (const ev of evidence) {
        if (!ev.quote || ev.quote.length < 10) {
            details.push({ claim: ev.claim, status: 'quote_too_short' });
            allPassed = false;
            continue;
        }
        const normalizedQuote = normalize(ev.quote);
        const found = normalizedKB.includes(normalizedQuote);
        details.push({ claim: ev.claim, status: found ? 'verified' : 'not_in_kb', quote: ev.quote });
        if (!found) allPassed = false;
    }

    return { passed: allPassed, details };
}

module.exports = { verify, normalize };
