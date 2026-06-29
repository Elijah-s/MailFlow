const test = require('node:test');
const assert = require('node:assert/strict');

const { detectHighRisk } = require('../services/autoReply/preflight');
const { checkOutput: sendGuardCheck, FORBIDDEN_PHRASES } = require('../services/autoReply/sendGuard');
const { scanReply: factsScan, scanUrls, scanPrices } = require('../services/autoReply/factsScanner');
const { verify: evidenceVerify, normalize } = require('../services/autoReply/evidenceVerifier');
const { extractFromEmail } = require('../services/autoReply/attachmentExtractor');
const { buildSystemPrompt, buildUserPrompt } = require('../services/autoReply/promptBuilder');
const { decideAction, verifyEvidence } = require('../services/autoReply/engine');
const knowledgeLoader = require('../services/autoReply/knowledgeLoader');

// ===== preflight.detectHighRisk =====

test('detectHighRisk blocks English refund keyword', () => {
    const result = detectHighRisk('I want a refund');
    assert.equal(result.blocked, true);
    assert.equal(result.reason, 'high_risk_keyword');
    assert.equal(result.keyword, 'refund');
});

test('detectHighRisk blocks Chinese refund keyword', () => {
    const result = detectHighRisk('我要退款', 'zh');
    assert.equal(result.blocked, true);
    assert.equal(result.keyword, '退款');
});

test('detectHighRisk blocks chargeback keyword', () => {
    const result = detectHighRisk('I filed a chargeback');
    assert.equal(result.blocked, true);
    assert.equal(result.keyword, 'chargeback');
});

test('detectHighRisk allows normal login question', () => {
    const result = detectHighRisk('How do I login to my account?');
    assert.equal(result.blocked, false);
});

test('detectHighRisk allows normal product question', () => {
    const result = detectHighRisk('How does the AI assistant work?');
    assert.equal(result.blocked, false);
});

// ===== sendGuard.checkOutput =====

test('sendGuard blocks guarantee phrase', () => {
    const result = sendGuardCheck('I guarantee this will work');
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'forbidden_phrase' && i.phrase === 'guarantee'), true);
});

test('sendGuard blocks promise phrase', () => {
    const result = sendGuardCheck('We promise to fix this');
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.phrase === 'promise'), true);
});

test('sendGuard blocks Chinese forbidden phrase', () => {
    const result = sendGuardCheck('我们保证会解决');
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.phrase === '保证'), true);
});

test('sendGuard allows normal reply', () => {
    const result = sendGuardCheck('This usually works well for most users');
    assert.equal(result.passed, true);
    assert.equal(result.issues.length, 0);
});

test('sendGuard blocks reply exceeding max length', () => {
    const result = sendGuardCheck('a'.repeat(2000));
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'reply_too_long'), true);
});

test('sendGuard allows reply within custom max length', () => {
    const result = sendGuardCheck('a'.repeat(100), { maxLength: 200 });
    assert.equal(result.passed, true);
});

// ===== factsScanner =====

test('factsScanner blocks unauthorized URL', () => {
    const facts = { allowedUrls: ['https://example.com'], pricing: {} };
    const result = factsScan('Visit https://evil.com for more info', facts);
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'url_not_whitelisted' && i.value === 'https://evil.com'), true);
});

test('factsScanner allows whitelisted URL', () => {
    const facts = { allowedUrls: ['https://example.com', 'https://app.example.com'], pricing: {} };
    const result = factsScan('Visit https://app.example.com', facts);
    assert.equal(result.passed, true);
});

test('factsScanner blocks unauthorized price', () => {
    const facts = { allowedUrls: [], pricing: { pro: '$9.99/month' } };
    const result = factsScan('Only $5.99/month', facts);
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'price_not_in_facts' && i.value === '$5.99/month'), true);
});

test('factsScanner allows authorized price', () => {
    const facts = { allowedUrls: [], pricing: { pro: '$9.99/month' } };
    const result = factsScan('The Pro plan is $9.99/month', facts);
    assert.equal(result.passed, true);
});

test('factsScanner passes clean reply', () => {
    const facts = { allowedUrls: ['https://example.com'], pricing: { pro: '$9.99/month' } };
    const result = factsScan('Visit https://example.com for $9.99/month plan', facts);
    assert.equal(result.passed, true);
});

// ===== evidenceVerifier =====

test('evidenceVerifier passes valid evidence', () => {
    const kb = 'Users can reset their password at https://example.com/reset.';
    const evidence = [{ claim: 'reset password', quote: 'Users can reset their password at' }];
    const result = evidenceVerify(evidence, kb);
    assert.equal(result.passed, true);
    assert.equal(result.details[0].status, 'verified');
});

test('evidenceVerifier fails quote too short', () => {
    const kb = 'Some knowledge base text';
    const evidence = [{ claim: 'test', quote: 'short' }];
    const result = evidenceVerify(evidence, kb);
    assert.equal(result.passed, false);
    assert.equal(result.details[0].status, 'quote_too_short');
});

test('evidenceVerifier fails quote not in KB', () => {
    const kb = 'Some knowledge base text';
    const evidence = [{ claim: 'test', quote: 'This text does not exist in knowledge base' }];
    const result = evidenceVerify(evidence, kb);
    assert.equal(result.passed, false);
    assert.equal(result.details[0].status, 'not_in_kb');
});

test('evidenceVerifier fails empty evidence', () => {
    const result = evidenceVerify([], 'some kb text');
    assert.equal(result.passed, false);
    assert.equal(result.reason, 'no_evidence_provided');
});

test('evidenceVerifier fails undefined evidence', () => {
    const result = evidenceVerify(undefined, 'some kb text');
    assert.equal(result.passed, false);
});

test('evidenceVerifier normalizes whitespace', () => {
    const kb = 'Users   can   reset   their   password';
    const evidence = [{ claim: 'test', quote: 'Users can reset their password' }];
    const result = evidenceVerify(evidence, kb);
    assert.equal(result.passed, true);
});

test('knowledgeLoader loads empty vault when path is missing', () => {
    knowledgeLoader.init('/tmp/mailflow-missing-knowledge-vault', { hotReload: false });
    const vault = knowledgeLoader.getVault();
    assert.equal(vault.missing, true);
    assert.equal(vault.text, '');
    assert.deepEqual(vault.files, []);
});

// ===== attachmentExtractor =====

test('attachmentExtractor extracts images within limits', () => {
    const email = {
        attachments: [
            { contentType: 'image/png', size: 200 * 1024, content: Buffer.alloc(100), filename: 'screen.png' },
            { contentType: 'image/jpeg', size: 300 * 1024, content: Buffer.alloc(100), filename: 'photo.jpg' },
        ],
    };
    const result = extractFromEmail(email);
    assert.equal(result.images.length, 2);
    assert.equal(result.audios.length, 0);
});

test('attachmentExtractor skips oversized images', () => {
    const email = {
        attachments: [
            { contentType: 'image/png', size: 8 * 1024 * 1024, content: Buffer.alloc(100) },
        ],
    };
    const result = extractFromEmail(email);
    assert.equal(result.images.length, 0);
});

test('attachmentExtractor skips inline images with cid', () => {
    const email = {
        attachments: [
            { contentType: 'image/png', size: 200 * 1024, content: Buffer.alloc(100), cid: 'logo@company' },
        ],
    };
    const result = extractFromEmail(email);
    assert.equal(result.images.length, 0);
});

test('attachmentExtractor extracts audio', () => {
    const email = {
        attachments: [
            { contentType: 'audio/mpeg', size: 1024 * 1024, content: Buffer.alloc(100), filename: 'sample.mp3' },
        ],
    };
    const result = extractFromEmail(email);
    assert.equal(result.images.length, 0);
    assert.equal(result.audios.length, 1);
});

test('attachmentExtractor ignores PDF', () => {
    const email = {
        attachments: [
            { contentType: 'application/pdf', size: 100 * 1024, content: Buffer.alloc(100) },
        ],
    };
    const result = extractFromEmail(email);
    assert.equal(result.images.length, 0);
    assert.equal(result.audios.length, 0);
});

// ===== engine.decideAction =====

test('decideAction returns auto_send for high confidence', () => {
    assert.equal(decideAction(0.95, { confidence: { autoSend: 0.92, draft: 0.75 } }), 'auto_send');
});

test('decideAction returns draft for medium confidence', () => {
    assert.equal(decideAction(0.85, { confidence: { autoSend: 0.92, draft: 0.75 } }), 'draft');
});

test('decideAction returns manual_required for low confidence', () => {
    assert.equal(decideAction(0.60, { confidence: { autoSend: 0.92, draft: 0.75 } }), 'manual_required');
});

test('decideAction uses default thresholds', () => {
    assert.equal(decideAction(0.93, {}), 'auto_send');
    assert.equal(decideAction(0.80, {}), 'draft');
    assert.equal(decideAction(0.70, {}), 'manual_required');
});
