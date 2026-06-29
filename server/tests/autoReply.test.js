const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeConfig, getStatus } = require('../services/autoReply/config');
const { parseMarkdown } = require('../services/autoReply/knowledge');
const { HIGH_RISK_PATTERNS, detectHighRisk } = require('../services/autoReply/preflight');
const { checkOutput: sendGuardCheck } = require('../services/autoReply/sendGuard');
const { scanReply: factsScan } = require('../services/autoReply/factsScanner');
const { buildEmbeddingsEndpoint } = require('../services/autoReply/embedding');
const { buildRerankEndpoint, parseRerankResponse } = require('../services/autoReply/reranker');
const { buildPolicyName, sanitizePolicyInput } = require('../services/autoReply/policy');
const autoReplyWorker = require('../services/autoReply/worker');

test('auto reply config defaults keep automatic behavior disabled', () => {
    const config = normalizeConfig({});
    assert.equal(config.enabled, false);
    assert.equal(config.autoSendEnabled, false);
    assert.equal(config.reranker.enabled, true);
    assert.equal(config.reranker.onFailure, 'manual_required');
    assert.equal(getStatus(config), 'disabled');
});

test('auto reply config clamps reranker thresholds', () => {
    const config = normalizeConfig({
        reranker: {
            topK: 1000,
            finalTopK: 1000,
            minTopScore: 9,
            minScoreGap: -1,
            timeoutMs: 100,
            onFailure: 'unexpected',
        },
    });

    assert.equal(config.reranker.topK, 50);
    assert.equal(config.reranker.finalTopK, 12);
    assert.equal(config.reranker.minTopScore, 1);
    assert.equal(config.reranker.minScoreGap, 0);
    assert.equal(config.reranker.timeoutMs, 1000);
    assert.equal(config.reranker.onFailure, 'manual_required');
});

test('auto reply kill switch overrides ready status', () => {
    const config = normalizeConfig({ enabled: true, autoSendEnabled: true, killSwitch: true });
    assert.equal(getStatus(config), 'stopped');
});

test('auto reply policy name uses product code first for legacy schema compatibility', () => {
    const name = buildPolicyName({ id: 1, email: 'contact@example.com', externalCode: 'ACCOUNT_A' }, 'CUSTOM');

    assert.equal(name, 'CUSTOM 自动回复策略');
    assert.ok(name.length <= 200);
});

test('auto reply policy input stays bounded for account policy upserts', () => {
    const input = sanitizePolicyInput({
        product: 'X'.repeat(120),
        enabled: true,
        autoSendEnabled: false,
        allowAttachmentEmails: true,
        hourlyLimit: 50,
        dailyLimit: -3,
        minConfidence: 2,
        settings: { channel: 'support' },
    });

    assert.equal(input.product.length, 80);
    assert.equal(input.enabled, true);
    assert.equal(input.autoSendEnabled, false);
    assert.equal(input.allowAttachmentEmails, true);
    assert.equal(input.hourlyLimit, 20);
    assert.equal(input.dailyLimit, 1);
    assert.equal(input.minConfidence, 1);
    assert.deepEqual(input.settings, { channel: 'support' });
});

test('knowledge markdown parser extracts frontmatter arrays and booleans', () => {
    const parsed = parseMarkdown(`---
id: email_binding
title: Email binding
product: account
status: published
autoReplyAllowed: true
keywords: [email already in use, binding]
---
## Answer
Use the account recovery flow.`);

    assert.equal(parsed.frontmatter.id, 'email_binding');
    assert.equal(parsed.frontmatter.autoReplyAllowed, true);
    assert.deepEqual(parsed.frontmatter.keywords, ['email already in use', 'binding']);
    assert.match(parsed.body, /account recovery/);
});

test('high risk patterns catch refund and legal intents', () => {
    assert.equal(HIGH_RISK_PATTERNS.some(pattern => pattern.test('I want a refund')), true);
    assert.equal(HIGH_RISK_PATTERNS.some(pattern => pattern.test('my lawyer will contact you')), true);
});

test('detectHighRisk blocks refund keyword', () => {
    const result = detectHighRisk('I want a refund');
    assert.equal(result.blocked, true);
    assert.equal(result.keyword, 'refund');
});

test('detectHighRisk blocks Chinese refund keyword', () => {
    const result = detectHighRisk('我要退款', 'zh');
    assert.equal(result.blocked, true);
    assert.equal(result.keyword, '退款');
});

test('detectHighRisk allows normal email', () => {
    const result = detectHighRisk('How do I login?');
    assert.equal(result.blocked, false);
});

test('send guard blocks forbidden phrases', () => {
    const result = sendGuardCheck('I guarantee this works');
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'forbidden_phrase'), true);
});

test('send guard allows normal reply', () => {
    const result = sendGuardCheck('This usually works well');
    assert.equal(result.passed, true);
});

test('send guard blocks too long reply', () => {
    const result = sendGuardCheck('a'.repeat(2000));
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'reply_too_long'), true);
});

test('facts scanner blocks unauthorized URL', () => {
    const facts = { allowedUrls: ['https://example.com'], pricing: {} };
    const result = factsScan('Visit https://evil.com', facts);
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'url_not_whitelisted'), true);
});

test('facts scanner blocks unauthorized price', () => {
    const facts = { allowedUrls: [], pricing: { pro: '$9.99/month' } };
    const result = factsScan('Only $5.99/month', facts);
    assert.equal(result.passed, false);
    assert.equal(result.issues.some(i => i.type === 'price_not_in_facts'), true);
});

test('facts scanner allows valid reply', () => {
    const facts = { allowedUrls: ['https://example.com'], pricing: { pro: '$9.99/month' } };
    const result = factsScan('Visit https://example.com for $9.99/month', facts);
    assert.equal(result.passed, true);
});

test('embedding endpoint builder creates OpenAI-compatible endpoint', () => {
    assert.equal(buildEmbeddingsEndpoint('https://api.example.com'), 'https://api.example.com/v1/embeddings');
    assert.equal(buildEmbeddingsEndpoint('https://api.example.com/v1'), 'https://api.example.com/v1/embeddings');
    assert.equal(buildEmbeddingsEndpoint('https://api.example.com/v1/embeddings'), 'https://api.example.com/v1/embeddings');
});

test('rerank endpoint builder and parser support OpenAI-compatible shape', () => {
    assert.equal(buildRerankEndpoint('https://api.example.com'), 'https://api.example.com/v1/rerank');
    assert.equal(buildRerankEndpoint('https://api.example.com/v1'), 'https://api.example.com/v1/rerank');
    assert.equal(buildRerankEndpoint('https://api.example.com/v1/rerank'), 'https://api.example.com/v1/rerank');

    assert.deepEqual(parseRerankResponse({
        results: [
            { index: 2, relevance_score: 0.91 },
            { index: 0, score: 0.73 },
        ],
    }), [
        { index: 2, score: 0.91 },
        { index: 0, score: 0.73 },
    ]);
});

test('auto reply worker claim uses SKIP LOCKED to avoid duplicate workers processing one job', () => {
    const sql = autoReplyWorker._internal.buildClaimNextJobSql('AutoReplyJobs');

    assert.match(sql, /FOR UPDATE SKIP LOCKED/);
    assert.match(sql, /UPDATE "AutoReplyJobs" AS job/);
    assert.match(sql, /RETURNING job\."id"/);
});
