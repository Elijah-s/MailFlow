const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Extract the repair functions from ai.js
const code = fs.readFileSync(path.join(__dirname, '../routes/ai.js'), 'utf8');
const startIdx = code.indexOf('function tryRepairTranslationJson');
const endMarker = 'function hasTranslationErrorSegments';
const endIdx = code.indexOf(endMarker);
eval(code.slice(startIdx, endIdx));

test('tryRepairTranslationJson - valid JSON array', () => {
    const input = JSON.stringify([
        { original: 'Hello', translated: '你好' },
        { original: 'World', translated: '世界' }
    ]);
    const result = tryRepairTranslationJson(input);
    assert.strictEqual(result.length, 2);
    assert.strictEqual(result[0].original, 'Hello');
    assert.strictEqual(result[1].translated, '世界');
});

test('tryRepairTranslationJson - escaped quotes in values', () => {
    const input = `[{"original":"She said \\"hello\\" to me","translated":"她说了\\"你好\\""},{"original":"Bye","translated":"再见"}]`;
    const result = tryRepairTranslationJson(input);
    assert.strictEqual(result.length, 2);
    assert.strictEqual(result[0].original, 'She said "hello" to me');
    assert.strictEqual(result[1].original, 'Bye');
});

test('tryRepairTranslationJson - newlines in values', () => {
    const input = `[{"original":"Line 1\\nLine 2","translated":"第一行\\n第二行"},{"original":"End","translated":"结束"}]`;
    const result = tryRepairTranslationJson(input);
    assert.strictEqual(result.length, 2);
    assert.ok(result[0].original.includes('Line 1'));
});

test('tryRepairTranslationJson - returns null for non-translation JSON', () => {
    const result = tryRepairTranslationJson('{"foo": "bar"}');
    assert.strictEqual(result, null);
});

test('tryRepairTranslationJson - returns null for empty input', () => {
    assert.strictEqual(tryRepairTranslationJson(''), null);
    assert.strictEqual(tryRepairTranslationJson(null), null);
});

test('tryRepairTranslationJson - handles brace depth with nested content', () => {
    const input = `[{"original":"Code: if (x > 0) { return true; }","translated":"代码：如果 (x > 0) { 返回 true; }"},{"original":"Done","translated":"完成"}]`;
    const result = tryRepairTranslationJson(input);
    assert.strictEqual(result.length, 2);
    assert.ok(result[0].original.includes('{ return true; }'));
});

test('tryRepairTranslationJson - production case with long email content', () => {
    // Simulates the production failure: AI returns valid-looking JSON but with
    // content that has properly escaped quotes
    const input = `[{"original":"Hello,\\n\\nThe \\"ll\\" and \\"y\\" should sound like \\"j\\" (John), and \\"z\\" and \\"c\\" like \\"s\\".","translated":"你好，\\n\\n\\"ll\\"和\\"y\\"应该发\\"j\\"的音（如John），\\"z\\"和\\"c\\"应该发\\"s\\"的音。"},{"original":"Thanks, Edgar","translated":"谢谢，Edgar"}]`;
    const result = tryRepairTranslationJson(input);
    assert.strictEqual(result.length, 2);
    assert.ok(result[0].original.includes('should sound like'));
    assert.strictEqual(result[1].original, 'Thanks, Edgar');
});
