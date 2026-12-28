const test = require('node:test');
const assert = require('node:assert/strict');

const {
    AI_REPLY_SIGNATURE_MAX_LENGTH,
    AiInvalidResponseError,
    finalizeConfiguredSignature,
    finalizeSmartPolishResult,
    getTeamNameFromEmail,
    hasMeaningfulSmartPolishContent,
    normalizeAiReplySignatureName,
    resolveAiReplySignature,
    serializeMailAccount,
} = require('../services/mailAccountPresentationService');

test('normalizes a complete AI reply signature and preserves supported brand characters', () => {
    assert.equal(normalizeAiReplySignatureName('  AlphaApp(AlphaBrand)  '), 'AlphaApp(AlphaBrand)');
    assert.equal(normalizeAiReplySignatureName('示例产品（客服团队）'), '示例产品（客服团队）');
    assert.equal(normalizeAiReplySignatureName('   '), null);
    assert.equal(normalizeAiReplySignatureName(null), null);
});

test('rejects multiline, control, HTML-like, and oversized signatures', () => {
    for (const value of [
        'AlphaApp\nAlphaBrand',
        '\nAlphaApp(AlphaBrand)',
        'AlphaApp(AlphaBrand)\n',
        'AlphaApp\u2028AlphaBrand',
        'AlphaApp\tAlphaBrand',
        '<b>AlphaApp</b>',
        'x'.repeat(AI_REPLY_SIGNATURE_MAX_LENGTH + 1),
        42,
        { name: 'AlphaApp(AlphaBrand)' },
    ]) {
        assert.throws(
            () => normalizeAiReplySignatureName(value),
            error => error?.code === 'INVALID_AI_REPLY_SIGNATURE_NAME' && error?.statusCode === 400,
        );
    }
});

test('preserves the current domain-derived team-name behavior', () => {
    assert.equal(getTeamNameFromEmail('contact@alpha.example.com'), 'The Alpha Team');
    assert.equal(getTeamNameFromEmail('support@beta-cloud_ops.example.com'), 'The BetaCloudOps Team');
    assert.equal(getTeamNameFromEmail('invalid'), 'The Support Team');
});

test('resolves configured and compatibility signature sources', () => {
    assert.deepEqual(resolveAiReplySignature({
        email: 'contact@alpha.example.com',
        aiReplySignatureName: 'AlphaApp(AlphaBrand)',
    }), {
        configuredName: 'AlphaApp(AlphaBrand)',
        effectiveName: 'AlphaApp(AlphaBrand)',
        legacyName: 'The Alpha Team',
        source: 'configured',
    });

    assert.equal(resolveAiReplySignature({
        email: 'contact@alpha.example.com',
        aiReplySignatureName: null,
    }).effectiveName, 'The Alpha Team');
});

test('serializes only approved mail-account fields without reading password', () => {
    const values = {
        id: 7,
        email: 'contact@alpha.example.com',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: 'contact@alpha.example.com',
        isActive: true,
        folders: ['INBOX'],
        externalCode: 'ALPHA',
        aiReplySignatureName: 'AlphaApp(AlphaBrand)',
        password: 'plain-secret',
    };
    const account = {
        get(field) {
            assert.notEqual(field, 'password');
            return values[field];
        },
    };

    const serialized = serializeMailAccount(account, {
        externalCodeLocked: true,
        externalCodeLegacy: true,
    });

    assert.equal(serialized.effectiveAiReplySignatureName, 'AlphaApp(AlphaBrand)');
    assert.equal(serialized.defaultAiReplySignatureName, 'The Alpha Team');
    assert.equal(serialized.externalCodeLocked, true);
    assert.equal(Object.hasOwn(serialized, 'password'), false);
});

test('finalizes only exact terminal signature lines and preserves body references', () => {
    const signature = resolveAiReplySignature({
        email: 'contact@alpha.example.com',
        aiReplySignatureName: 'AlphaApp(AlphaBrand)',
    });
    const source = [
        'Hello,',
        '',
        'The Alpha Team remains part of the quoted customer text.',
        'The Other Team',
        '',
        'Best regards,',
        '',
        'The Alpha Team',
        '',
        'AlphaApp(AlphaBrand)',
    ].join('\r\n');

    const finalized = finalizeConfiguredSignature(source, signature);
    assert.match(finalized, /The Alpha Team remains part of the quoted customer text\./);
    assert.match(finalized, /The Other Team/);
    assert.match(finalized, /Best regards,\n\nAlphaApp\(AlphaBrand\)$/);
    assert.equal(finalized.split('\n').filter(line => line === 'AlphaApp(AlphaBrand)').length, 1);
});

test('rejects signature-only configured output and leaves null-config output untouched', () => {
    const configured = resolveAiReplySignature({
        email: 'contact@alpha.example.com',
        aiReplySignatureName: 'AlphaApp(AlphaBrand)',
    });
    assert.throws(
        () => finalizeConfiguredSignature('<<<REPLY>>>\nThe Alpha Team', configured),
        error => error?.code === 'AI_INVALID_RESPONSE' && error?.statusCode === 502 && error?.retryable === true,
    );

    const original = { polished: '', polishedChinese: null };
    const compatibility = resolveAiReplySignature({
        email: 'contact@alpha.example.com',
        aiReplySignatureName: null,
    });
    assert.equal(finalizeSmartPolishResult(original, compatibility), original);
});

test('does not create a signature-only Chinese review section', () => {
    const signature = resolveAiReplySignature({
        email: 'contact@alpha.example.com',
        aiReplySignatureName: 'AlphaApp(AlphaBrand)',
    });
    const finalized = finalizeSmartPolishResult({
        polished: 'Hello,\n\nWe can help.',
        polishedChinese: 'The Alpha Team',
    }, signature);

    assert.equal(finalized.polished, 'Hello,\n\nWe can help.\n\nAlphaApp(AlphaBrand)');
    assert.equal(finalized.polishedChinese, null);
});

test('exports AiInvalidResponseError and hasMeaningfulSmartPolishContent and preserves special configured signature text', () => {
    const signature = resolveAiReplySignature({
        email: 'contact@alpha.example.com',
        aiReplySignatureName: 'Team *VIP*',
    });
    assert.equal(hasMeaningfulSmartPolishContent('Hello,\n\nTeam *VIP*', signature), true);
    assert.equal(hasMeaningfulSmartPolishContent('Team *VIP*', signature), false);
    assert.equal(hasMeaningfulSmartPolishContent('   ', signature), false);

    const finalized = finalizeSmartPolishResult({
        polished: 'Hello,\n\nWe can help.',
        polishedChinese: '您好，\n\n我们可以协助。',
    }, signature);
    assert.equal(finalized.polished, 'Hello,\n\nWe can help.\n\nTeam *VIP*');
    assert.equal(finalized.polishedChinese, '您好，\n\n我们可以协助。\n\nTeam *VIP*');

    const error = new AiInvalidResponseError();
    assert.equal(error.code, 'AI_INVALID_RESPONSE');
    assert.equal(error.statusCode, 502);
});
