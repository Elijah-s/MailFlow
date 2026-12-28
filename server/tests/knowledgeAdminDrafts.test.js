'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const { createDraftService, MAX_FILE_BYTES } = require('../services/knowledgeAdmin/draftService');
const { convertDocx } = require('../services/knowledgeAdmin/docx');
const { fakeModels, fakeClient, ai } = require('./helpers/knowledgeAdmin');

function setup(options = {}) {
    const models = fakeModels();
    const client = fakeClient();
    const drafts = createDraftService({ models, client, ai, ...options });
    return { models, client, drafts };
}
const instruction = { knowledgeBaseId: 'kb', instruction: '退款挽留改为500积分', userId: 1 };

test('locating drafts excludes official-site docs, persists candidates, and reloads current document', async () => {
    const { models, client, drafts } = setup();
    client.documents.set('site', { knowledgeId: 'site', fileName: '官网-退款.md', parseStatus: 'completed', markdown: '官网资料' });
    const draft = await drafts.fromInstruction(instruction);
    assert.equal(draft.id, '1');
    assert.deepEqual(draft.candidates, [{ fileName: '退款.md', score: 1 }]);
    assert.deepEqual((await drafts.get(draft.id)).candidates, draft.candidates);
    assert.match(models.rows[0].beforeMarkdown, /300/);
    client.documents.get('old').markdown = '# 最新标题\n300';
    await drafts.fromInstruction({ ...instruction, fileName: '退款.md' });
    assert.match(models.rows[1].beforeMarkdown, /最新标题/);
});

test('no candidates, official targets, ambiguous files and missing KB fail clearly', async () => {
    const { client, drafts } = setup();
    client.search = async () => [];
    await assert.rejects(drafts.fromInstruction(instruction), { statusCode: 422 });
    await assert.rejects(drafts.fromInstruction({ ...instruction, fileName: '官网-退款.md' }), { statusCode: 403 });
    client.documents.set('duplicate', { ...client.documents.get('old'), knowledgeId: 'duplicate' });
    await assert.rejects(drafts.fromInstruction({ ...instruction, fileName: '退款.md' }), /同名文档/);
    await assert.rejects(drafts.fromInstruction({ ...instruction, knowledgeBaseId: 'other' }), { statusCode: 404 });
});

test('file drafts replace md, add topics, warn about pictures, and reject name/type/size conflicts', async () => {
    const { drafts } = setup();
    const args = { knowledgeBaseId: 'kb', fileName: '退款.md', file: { originalname: 'upload.md', buffer: Buffer.from('# 退款\n500') }, userId: 1 };
    assert.equal((await drafts.fromFile(args)).source, 'file');
    const tiny = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    const added = await drafts.fromFile({ ...args, fileName: undefined, newFileName: '新主题.md',
        file: { originalname: 'upload.md', buffer: Buffer.from(`# 新主题\n![图](data:image/gif;base64,${tiny})`) } });
    assert.ok(added.warnings.some(warning => warning.code === 'IMAGE_REVIEW_REQUIRED'));
    await assert.rejects(drafts.fromFile({ ...args, fileName: undefined, newFileName: '退款.md' }), { statusCode: 409 });
    await assert.rejects(drafts.fromFile({ ...args, file: { originalname: 'x.pdf', buffer: Buffer.from('x') } }), { statusCode: 400 });
    await assert.rejects(drafts.fromFile({ ...args, file: { originalname: 'x.md', buffer: Buffer.alloc(MAX_FILE_BYTES + 1) } }), { statusCode: 413 });
    await assert.rejects(drafts.fromFile({ ...args, fileName: '../x.md' }), { statusCode: 400 });
});

async function docxFixture() {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="gif" ContentType="image/gif"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:r><w:t>退款挽留500积分</w:t></w:r></w:p><w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="截图"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId2"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body></w:document>');
    zip.file('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image.gif"/></Relationships>');
    zip.file('word/media/image.gif', Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'));
    return zip.generateAsync({ type: 'nodebuffer' });
}

test('a real small docx with an image converts and becomes a file draft', async () => {
    const buffer = await docxFixture();
    const result = await convertDocx(buffer);
    assert.match(result.markdown, /500/);
    assert.match(result.markdown, /data:image\/gif;base64/);
    const { drafts } = setup();
    const draft = await drafts.fromFile({ knowledgeBaseId: 'kb', fileName: '退款.md', file: { originalname: '截图.docx', buffer } });
    assert.ok(draft.warnings.some(warning => warning.code === 'IMAGE_REVIEW_REQUIRED'));
});

test('rollback uses published prior markdown with fresh current base; history omits bodies and permits only valid rollback', async () => {
    const { models, drafts } = setup();
    const original = await drafts.fromInstruction(instruction);
    await models.rows[0].update({ status: 'published', beforeMarkdown: '# 曾经的规则\n200', publishedBy: 1 });
    const rollback = await drafts.rollback(original.id, 1);
    assert.equal(rollback.source, 'rollback');
    assert.match(models.rows[1].beforeMarkdown, /300/);
    assert.equal(models.rows[1].afterMarkdown, '# 曾经的规则\n200');
    const history = await drafts.revisions({ knowledgeBaseId: 'kb', fileName: '退款.md' });
    assert.equal(history[1].createdByName, '测试管理员');
    assert.equal(history[1].canRollback, true);
    assert.equal(history[0].canRollback, false);
    assert.equal('beforeMarkdown' in history[1], false);
    assert.equal((await drafts.discard(rollback.id)).status, 'discarded');
    await assert.rejects(drafts.discard(original.id), { statusCode: 409 });
});

module.exports = { docxFixture };

test('new topics get the next number, the product prefix, a standard header and no base', async () => {
    const { models, client } = setup();
    client.documents.set('a', { knowledgeId: 'a', fileName: '03-GammaApp-退款与挽留.md', parseStatus: 'completed', markdown: '# GammaApp · 退款与挽留\n\n## 问题\n![图](data:image/png;base64,AAAA)' });
    client.documents.set('b', { knowledgeId: 'b', fileName: '11-GammaApp-其他问题.md', parseStatus: 'completed', markdown: '# x' });
    client.documents.set('c', { knowledgeId: 'c', fileName: '官网-16-隐私政策.md', parseStatus: 'completed', markdown: '# y' });
    let seen;
    const editor = { ...ai, async createTopic(input) { seen = input; return ai.createTopic(input); } };
    const local = createDraftService({ models, client, ai: editor });
    const draft = await local.fromNewTopic({ knowledgeBaseId: 'kb', instruction: '新增发票问题：客户问能否开发票，回复可以', userId: 1 });
    assert.equal(draft.fileName, '12-GammaApp-发票问题.md');
    assert.equal(draft.source, 'new_topic');
    assert.equal(draft.status, 'draft');
    assert.ok(draft.diff.every(row => row.type === 'add'));
    const row = models.rows.at(-1);
    assert.equal(row.baseKnowledgeId, null);
    assert.equal(row.beforeMarkdown, '');
    assert.match(row.afterMarkdown, /^# GammaApp · 发票问题\n\n> 适用产品：GammaApp。来源：知识库更新助手，\d{4}-\d{2}-\d{2} 新建。\n\n## 能开发票吗？/);
    assert.deepEqual(seen.existingTitles.sort(), ['其他问题', '退款', '退款与挽留'].sort());
    assert.doesNotMatch(seen.example, /base64/);
    const named = await local.fromNewTopic({ knowledgeBaseId: 'kb', instruction: '新增发票问题', topicName: '开票/报销', userId: 1 });
    assert.equal(named.fileName, '12-GammaApp-开票报销.md');
    await assert.rejects(local.fromNewTopic({ knowledgeBaseId: 'kb', instruction: '新增', topicName: '其他问题', userId: 1 }), { statusCode: 409 });
    await assert.rejects(local.fromNewTopic({ knowledgeBaseId: 'kb', instruction: '', userId: 1 }), { statusCode: 400 });
});

test('an instruction with no matching document suggests creating a new topic', async () => {
    const { client, drafts } = setup();
    client.search = async () => [];
    await assert.rejects(drafts.fromInstruction(instruction), { statusCode: 422, code: 'TARGET_NOT_FOUND' });
});

test('document content returns the current markdown without the revision marker, including official docs', async () => {
    const { client, drafts } = setup();
    client.documents.get('old').markdown = '# 退款\n![图](data:image/webp;base64,AAAA)\n\n<!-- mail-knowledge-revision:7 -->\n';
    client.documents.set('site', { knowledgeId: 'site', fileName: '官网-01-介绍.md', parseStatus: 'completed', markdown: '# 官网' });
    const content = await drafts.documentContent({ knowledgeBaseId: 'kb', fileName: '退款.md' });
    assert.equal(content.markdown, '# 退款\n![图](data:image/webp;base64,AAAA)\n');
    assert.equal(content.readOnly, false);
    assert.equal((await drafts.documentContent({ knowledgeBaseId: 'kb', fileName: '官网-01-介绍.md' })).readOnly, true);
    await assert.rejects(drafts.documentContent({ knowledgeBaseId: 'kb', fileName: '不存在.md' }), { statusCode: 404 });
});

test('pasted screenshots are compressed, placed at the AI-chosen token, and appended with a warning when dropped', async () => {
    const sharp = require('sharp');
    const png = (await sharp({ create: { width: 2000, height: 800, channels: 3, background: '#336699' } }).png().toBuffer()).toString('base64');
    const shot = `data:image/png;base64,${png}`;
    const { models, client } = setup();
    let prompt;
    const editor = { ...ai, async edit(input) { prompt = input.instruction; return { ...(await ai.edit(input)), document: input.document.replace('300', '500') + '\n⟦NEW 1⟧\n' }; } };
    const drafts = createDraftService({ models, client, ai: editor });
    const draft = await drafts.fromInstruction({ ...instruction, images: [shot] });
    assert.match(prompt, /⟦NEW 1⟧/);
    const after = models.rows.at(-1).afterMarkdown;
    assert.match(after, /!\[截图 1\]\(data:image\/webp;base64,/);
    assert.doesNotMatch(after, /⟦NEW/);
    assert.ok(draft.diff.some(row => row.type === 'add' && /\[图片 \d\]/.test(row.text)));
    const dropping = createDraftService({ models, client, ai });
    const second = await dropping.fromInstruction({ ...instruction, images: [shot] });
    assert.ok(second.warnings.some(w => w.code === 'NEW_IMAGE_APPENDED'));
    assert.match(models.rows.at(-1).afterMarkdown, /!\[截图 1\]\(data:image\/webp;base64,[^)]+\)\n$/);
    await assert.rejects(dropping.fromInstruction({ ...instruction, images: ['data:text/html;base64,AAAA'] }), { statusCode: 400 });
    await assert.rejects(dropping.fromInstruction({ ...instruction, images: [shot, shot, shot, shot, shot] }), { statusCode: 400 });
});

test('new topics keep pasted screenshot tokens from the AI body', async () => {
    const { models, client } = setup();
    const shot = 'data:image/png;base64,' + (await require('sharp')({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).png().toBuffer()).toString('base64');
    const editor = { ...ai, async createTopic(input) { return { ...(await ai.createTopic(input)), body: '## 怎么开发票？\n\n⟦NEW 1⟧\n\n**回复话术**：可以。' }; } };
    await createDraftService({ models, client, ai: editor }).fromNewTopic({ knowledgeBaseId: 'kb', instruction: '新增发票问题，截图是开票入口', images: [shot], userId: 1 });
    assert.match(models.rows.at(-1).afterMarkdown, /## 怎么开发票？\n\n!\[截图 1\]\(data:image\//);
});
