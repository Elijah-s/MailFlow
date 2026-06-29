const test = require('node:test');
const assert = require('node:assert/strict');

const {
    isAiLegitimate,
    isLegitSpamFolderEmail,
    isSpamMarkedInboxEmail,
} = require('../utils/spamAnomalies');

test('isAiLegitimate detects boolean and string true', () => {
    assert.equal(isAiLegitimate({ spamAnalysisResult: { isLegitimate: true } }), true);
    assert.equal(isAiLegitimate({ spamAnalysisResult: { isLegitimate: 'true' } }), true);
    assert.equal(isAiLegitimate({ spamAnalysisResult: { isLegitimate: false } }), false);
});

test('isLegitSpamFolderEmail only matches spam-folder legitimate emails', () => {
    assert.equal(isLegitSpamFolderEmail({
        folder: '垃圾邮件',
        spamAnalysisResult: { isLegitimate: true },
    }), true);
    assert.equal(isLegitSpamFolderEmail({
        folder: 'INBOX',
        spamAnalysisResult: { isLegitimate: true },
    }), false);
});

test('isSpamMarkedInboxEmail only detects spam auto-hidden emails still in inbox', () => {
    assert.equal(isSpamMarkedInboxEmail({
        folder: 'INBOX',
        category: 'spam',
        handlingStatus: 'on_hold',
    }), true);
    assert.equal(isSpamMarkedInboxEmail({
        folder: '收件箱',
        category: null,
        handlingStatus: 'on_hold',
    }), false);
    assert.equal(isSpamMarkedInboxEmail({
        folder: '垃圾邮件',
        category: 'spam',
        handlingStatus: 'on_hold',
    }), false);
});
