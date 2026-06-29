const test = require('node:test');
const assert = require('node:assert/strict');

const { extractDedupTargetEmailId, isSelfDedupFalsePositive } = require('../utils/dedupReason');

test('extractDedupTargetEmailId parses target id from dedup-check reason', () => {
    assert.equal(extractDedupTargetEmailId('重复邮件：收件箱已存在相同邮件 (ID: 20266)'), 20266);
});

test('extractDedupTargetEmailId returns null when no id exists', () => {
    assert.equal(extractDedupTargetEmailId('普通垃圾邮件'), null);
});

test('isSelfDedupFalsePositive detects self-matching dedup record', () => {
    assert.equal(isSelfDedupFalsePositive({
        id: 20266,
        spamAnalysisResult: {
            model: 'dedup-check',
            reason: '重复邮件：收件箱已存在相同邮件 (ID: 20266)',
        },
    }), true);
});

test('isSelfDedupFalsePositive ignores non-self dedup records', () => {
    assert.equal(isSelfDedupFalsePositive({
        id: 20266,
        spamAnalysisResult: {
            model: 'dedup-check',
            reason: '重复邮件：收件箱已存在相同邮件 (ID: 12345)',
        },
    }), false);
});
