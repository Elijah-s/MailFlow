const test = require('node:test');
const assert = require('node:assert/strict');

const {
    _internal: {
        buildSmartPolishSystemPrompt,
        resolveCustomerGreetingName,
    },
} = require('../routes/ai');

test('smart polish resolves high-confidence greeting name from display name', () => {
    const result = resolveCustomerGreetingName({
        fromName: 'Alex Carter',
        from: 'carter.alex2026@example.com',
    });

    assert.deepEqual(result, {
        displayName: 'Alex Carter',
        greetingName: 'Alex',
        confidence: 'high',
        source: 'fromName',
    });
});

test('smart polish derives medium-confidence greeting name from email local part', () => {
    const result = resolveCustomerGreetingName({
        fromName: '',
        from: 'carter.alex2026@example.com',
    });

    assert.equal(result.displayName, 'Carter Alex');
    assert.equal(result.greetingName, 'Alex');
    assert.equal(result.confidence, 'medium');
    assert.equal(result.source, 'emailLocalPart');
});

test('smart polish rejects generic sender names instead of inventing a greeting name', () => {
    const result = resolveCustomerGreetingName({
        fromName: 'Support',
        from: 'noreply@example.com',
    });

    assert.deepEqual(result, {
        displayName: '',
        greetingName: '',
        confidence: 'none',
        source: 'none',
    });
});

test('smart polish prompt instructs the model to use reliable greeting names only', () => {
    const prompt = buildSmartPolishSystemPrompt({
        teamName: 'The AlphaApp Team',
        fromName: '',
        originalEmail: { from: 'carter.alex2026@example.com' },
        originalSubject: 'Credits question',
        originalBodySnippet: 'Hello, I have a question about credits.',
    });

    assert.match(prompt, /Customer greeting name: Alex/);
    assert.match(prompt, /Customer name confidence: medium/);
    assert.match(prompt, /begin the reply with a natural greeting that uses the Customer greeting name exactly/);
    assert.match(prompt, /Do not invent a customer name/);
    assert.match(prompt, /Output clean plain text ONLY/);
    assert.match(prompt, /NEVER use Markdown formatting/);
});
