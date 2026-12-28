'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { maskImages, restoreImages, stripMarker, withMarker } = require('../services/knowledgeAdmin/markdownImages');
const { compressImages } = require('../services/knowledgeAdmin/images');
const { checkChanges } = require('../services/knowledgeAdmin/checks');
const { buildDiff } = require('../services/knowledgeAdmin/diff');
const { parseResult } = require('../services/knowledgeAdmin/aiEdit');

const ref = `resource://${'x'.repeat(22)}`;
const tiny = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

test('image mask restores exact bytes and rejects missing, duplicate and invented tokens', () => {
    const original = `# 标题\n![图](${tiny})\n![](${ref})`;
    const masked = maskImages(original);
    assert.equal(masked.images.length, 2);
    assert.doesNotMatch(masked.text, /base64|resource:/);
    assert.equal(restoreImages(masked.text, masked.images), original);
    assert.throws(() => restoreImages(masked.text.replace('⟦IMG 1⟧', ''), masked.images), { code: 'IMAGE_TOKEN_MISSING' });
    assert.throws(() => restoreImages(masked.text + '⟦IMG 2⟧', masked.images), { code: 'IMAGE_TOKEN_DUPLICATED' });
    assert.throws(() => restoreImages(masked.text + '⟦IMG 3⟧', masked.images), { code: 'IMAGE_TOKEN_MISSING' });
});

test('transport marker is replaced only at the end and excluded from diff/no-change checks', () => {
    const first = withMarker('# 测试', '12');
    const next = withMarker(first, '13');
    assert.doesNotMatch(next, /revision:12/);
    assert.match(next, /revision:13/);
    assert.equal(stripMarker(next).trim(), '# 测试');
    assert.equal(stripMarker('<!-- mail-knowledge-revision:12 -->\n正文'), '<!-- mail-knowledge-revision:12 -->\n正文');
    assert.throws(() => checkChanges(first, next), { code: 'NO_CHANGE' });
    assert.equal(buildDiff(first, next).some(row => row.type === 'add' || row.type === 'remove'), false);
});

test('protected policy, added other-product and large change are visible warnings', () => {
    const warnings = checkChanges(
        '来源：从 ProductAlpha 补充\n以本条为准：可下载授权\n退款300',
        'ProductBeta 退款500',
        { source: 'instruction', knowledgeBaseName: 'ProductGamma', knownProducts: ['ProductAlpha', 'ProductBeta', 'ProductGamma'] },
    );
    assert.deepEqual(warnings.map(warning => warning.code).sort(), ['LARGE_CHANGE', 'OTHER_PRODUCT', 'PROTECTED_REMOVED']);
});

test('two changed lines below 30 percent with two interior hunks are not a large change', () => {
    const short = Array.from({ length: 10 }, (_, i) => `原第${i}行`);
    const shortChanged = [...short]; shortChanged[4] = '改写一'; shortChanged[5] = '改写二';
    assert.equal(checkChanges(short.join('\n'), shortChanged.join('\n'), { source: 'instruction' }).length, 0);
    const lines = Array.from({ length: 30 }, (_, i) => `第${i}行`);
    const changed = [...lines];
    changed[8] = '调整第一段'; changed[22] = '调整第二段';
    assert.equal(checkChanges(lines.join('\n'), changed.join('\n'), { source: 'instruction' }).length, 0);
    const diff = buildDiff(lines.join('\n'), changed.join('\n'));
    assert.equal(diff.filter(row => row.type === 'skip').length, 3);
    assert.equal(diff.filter(row => row.type === 'add').length, 2);
});

test('compression shrinks a large PNG to webp of at most 1600px and preserves a smaller original', async () => {
    const png = await sharp({ create: { width: 2400, height: 1600, channels: 3, background: '#ff8844' } }).png().toBuffer();
    const original = `![截图](data:image/png;base64,${png.toString('base64')})`;
    const result = await compressImages(original);
    assert.ok(result.length < original.length);
    const image = maskImages(result).images[0];
    assert.match(image.uri, /^data:image\/webp/);
    assert.equal((await sharp(Buffer.from(image.uri.split(',')[1], 'base64')).metadata()).width, 1600);
    assert.equal(await compressImages(`![](${tiny})`), `![](${tiny})`);
});

test('resource images are fetched and inlined; unreadable images fail clearly', async () => {
    const calls = [];
    const result = await compressImages(`![图](${ref})`, { knowledgeBaseId: 'kb', fetchImage: async args => {
        calls.push(args); return { contentType: 'image/gif', body: Buffer.from(tiny.split(',')[1], 'base64') };
    } });
    assert.equal(calls[0].knowledgeBaseId, 'kb');
    assert.equal(calls[0].ref, ref);
    assert.doesNotMatch(result, /resource:/);
    await assert.rejects(compressImages('![](data:image/png;base64,bm90LWltYWdl)'), /图片读取或压缩失败/);
});

test('AI JSON errors and invalid verification questions surface instead of defaulting', () => {
    for (const text of ['not json', '{}', '{"verifyQuestions":[]}', '{"verifyQuestions":["only one"]}']) assert.throws(() => parseResult(text), { statusCode: 422 });
    assert.throws(() => parseResult('{"found":false}'), /没有找到要修改/);
    assert.deepEqual(parseResult('{"verifyQuestions":["退款？","积分？"]}').verifyQuestions, ['退款？', '积分？']);
});

test('AI JSON wrapped in a code fence or surrounding sentences is still parsed', () => {
    const body = JSON.stringify({ found: true, summary: '改为500积分', document: '# 退款\n示例：\n```\n代码\n```\n', verifyQuestions: ['退款？', '积分？'] });
    for (const text of [`\`\`\`json\n${body}\n\`\`\``, `好的，结果如下：\n${body}`, `${body}\n以上为修改结果。`, `\`\`\`\n${body}\n\`\`\`\n`]) {
        const parsed = parseResult(text);
        assert.equal(parsed.summary, '改为500积分');
        assert.match(parsed.document, /```\n代码/);
    }
    assert.throws(() => parseResult('```json\n不是 JSON\n```'), { statusCode: 422 });
});

test('compressing an already compressed document leaves its WebP images untouched', async () => {
    const png = await require('sharp')({ create: { width: 2400, height: 900, channels: 3, background: '#88aacc' } }).png().toBuffer();
    const once = await compressImages(`![图](data:image/png;base64,${png.toString('base64')})`);
    assert.match(once, /data:image\/webp/);
    assert.equal(await compressImages(once), once);
});

test('screenshots are sent as image parts and a text-only model gets a plain retry', async () => {
    const { createAiEditor, withImages } = require('../services/knowledgeAdmin/aiEdit');
    const parts = withImages([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], ['data:image/webp;base64,AAAA']);
    assert.deepEqual(parts[1].content, [{ type: 'text', text: 'u' }, { type: 'image_url', image_url: { url: 'data:image/webp;base64,AAAA' } }]);
    const sent = [];
    const reply = JSON.stringify({ found: true, summary: '加截图', document: 'doc ⟦NEW 1⟧', verifyQuestions: ['a？', 'b？'] });
    const scheduler = { resolveConfiguredFeatureCandidates: () => [{}], runFeature: async (_f, { run }) => run({ provider: { id: 'p' }, model: 'm' }) };
    const editor = createAiEditor({ getAiConfig: () => ({}), scheduler, recordUsage: async () => {}, providerCall: async ({ messages }) => {
        sent.push(messages);
        if (Array.isArray(messages.at(-1).content)) throw new Error('API request failed: 400');
        return { text: reply };
    } });
    const result = await editor.edit({ instruction: 'x', document: 'doc', knowledgeBaseName: 'ProductBeta', images: ['data:image/webp;base64,AAAA'] });
    assert.equal(result.document, 'doc ⟦NEW 1⟧');
    assert.equal(sent.length, 2);
    assert.ok(Array.isArray(sent[0].at(-1).content));
    assert.equal(typeof sent[1].at(-1).content, 'string');
});
