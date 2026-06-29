const test = require('node:test');
const assert = require('node:assert/strict');

const {
    isTranslationPreloadDirection,
    isTranslationPreloadFolder,
} = require('../services/translationPreloader');

test('预翻译方向包含来信与已发', () => {
    assert.equal(isTranslationPreloadDirection('incoming'), true);
    assert.equal(isTranslationPreloadDirection('outgoing'), true);
    assert.equal(isTranslationPreloadDirection('draft'), false);
    assert.equal(isTranslationPreloadDirection(null), false);
});

test('预翻译范围包含收件箱', () => {
    assert.equal(isTranslationPreloadFolder('INBOX'), true);
    assert.equal(isTranslationPreloadFolder('收件箱'), true);
});

test('预翻译范围保留垃圾邮件与已删除文件夹', () => {
    assert.equal(isTranslationPreloadFolder('垃圾邮件'), true);
    assert.equal(isTranslationPreloadFolder('Junk'), true);
    assert.equal(isTranslationPreloadFolder('Spam'), true);
    assert.equal(isTranslationPreloadFolder('Trash'), true);
    assert.equal(isTranslationPreloadFolder('已删除'), true);
});

test('预翻译范围包含已发文件夹', () => {
    assert.equal(isTranslationPreloadFolder('Sent'), true);
    assert.equal(isTranslationPreloadFolder('Sent Mail'), true);
    assert.equal(isTranslationPreloadFolder('已发送'), true);
    assert.equal(isTranslationPreloadFolder('发件箱'), true);
});

test('预翻译范围不包含普通归档文件夹', () => {
    assert.equal(isTranslationPreloadFolder('已归档'), false);
    assert.equal(isTranslationPreloadFolder('Archive'), false);
});
