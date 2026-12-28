'use strict';

const crypto = require('crypto');
const { Op } = require('sequelize');
const { failure } = require('./errors');
const { maskImages, restoreImages, stripMarker } = require('./markdownImages');
const { compressImages } = require('./images');
const { checkChanges } = require('./checks');
const { buildDiff } = require('./diff');
const { convertDocx } = require('./docx');
const { createAiEditor } = require('./aiEdit');
const { prepareAttachments, attachmentPrompt, placeAttachments } = require('./attachments');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const isReadOnly = fileName => fileName.startsWith('官网-');
const sha256 = markdown => crypto.createHash('sha256').update(markdown).digest('hex');

function validateFileName(fileName) {
    if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255 || !/\.md$/i.test(fileName)
        // eslint-disable-next-line no-control-regex -- rejects control characters in user-supplied file names
        || /[\\/\x00-\x1f]/.test(fileName) || fileName.trim() !== fileName) throw failure('文档名称必须是有效的 .md 文件名', 400);
    if (isReadOnly(fileName)) throw failure('官网资料为只读，请通过重新抓取更新', 403);
    return fileName;
}

const topicTitle = fileName => fileName.replace(/\.md$/i, '').replace(/^(?:官网-)?\d+-(?:[^-]+-)?/, '');
// eslint-disable-next-line no-control-regex -- strips control characters from generated titles
const sanitizeTitle = title => String(title || '').replace(/[\\/:*?"<>|\x00-\x1f.#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);

// Existing files are named "<NN>-<Product>-<topic>.md"; reuse their product spelling for new topics.
function productPrefix(documents, knowledgeBaseName) {
    const counts = new Map();
    for (const doc of documents) {
        const match = doc.fileName.match(/^\d+-([^-]+)-/);
        if (match) counts.set(match[1], (counts.get(match[1]) || 0) + 1);
    }
    const best = [...counts].sort((a, b) => b[1] - a[1])[0];
    return best ? best[0] : sanitizeTitle(knowledgeBaseName.replace(/\s*知识库\s*$/, '')) || '知识库';
}

function draftDto(row) {
    return { id: String(row.id), knowledgeBaseId: row.knowledgeBaseId, fileName: row.fileName, source: row.source,
        instruction: row.instruction, status: row.status, publishStage: row.publishStage || null, summary: row.summary,
        candidates: row.candidates || [], diff: buildDiff(row.beforeMarkdown, row.afterMarkdown), warnings: row.warnings,
        verification: row.verification || null, error: row.error || null, createdAt: row.createdAt, publishedAt: row.publishedAt || null };
}

function createDraftService({ models = require('../../models'), client = require('./weknoraWriteClient'), ai, getAiConfig,
    compress = compressImages, docx = convertDocx } = {}) {
    const Revision = models.KnowledgeDocumentRevision;
    const editor = ai || createAiEditor({ getAiConfig });

    async function knowledgeBase(knowledgeBaseId, signal) {
        if (typeof knowledgeBaseId !== 'string' || !knowledgeBaseId || knowledgeBaseId.length > 64) throw failure('请选择业务线知识库', 400);
        const found = (await client.listKnowledgeBases({ signal })).find(base => base.id === knowledgeBaseId);
        if (!found) throw failure('知识库不存在或没有访问权限', 404);
        return found;
    }

    async function currentDocument(knowledgeBaseId, fileName, signal, { allowMissing = false } = {}) {
        const matches = (await client.listDocuments({ knowledgeBaseId, signal })).filter(doc => doc.fileName === fileName);
        if (matches.length > 1) throw failure('知识库中存在同名文档，请先在后台确认保留版本', 409);
        if (!matches.length) {
            if (allowMissing) return null;
            throw failure('文档不存在，请刷新文档列表', 404);
        }
        const document = matches[0];
        if (document.parseStatus !== 'completed') throw failure('文档尚未解析完成，请稍后重试', 409);
        const markdown = await client.downloadDocument({ knowledgeId: document.knowledgeId, signal });
        return { ...document, markdown, sha256: sha256(markdown) };
    }

    async function rowById(id) {
        if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) throw failure('修订记录不存在', 404);
        const row = await Revision.findByPk(id);
        if (!row) throw failure('修订记录不存在', 404);
        return row;
    }

    async function saveDraft({ knowledgeBaseId, fileName, source, instruction = '', base, afterMarkdown, summary,
        warnings = [], verifyQuestions, candidates = [], userId }) {
        return Revision.create({ knowledgeBaseId, fileName, source, instruction, baseKnowledgeId: base?.knowledgeId || null,
            baseSha256: base?.sha256 || null, beforeMarkdown: base?.markdown || '', afterMarkdown, summary, warnings,
            verifyQuestions, candidates, status: 'draft', createdBy: userId ?? null });
    }

    async function fromInstruction({ knowledgeBaseId, instruction, fileName, images, userId, signal }) {
        if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 1000) throw failure('修改要求需要 1 到 1000 个字', 400);
        const attachments = await prepareAttachments(images, compress);
        const baseInfo = await knowledgeBase(knowledgeBaseId, signal);
        let candidates = [];
        if (!fileName) {
            const documents = await client.listDocuments({ knowledgeBaseId, signal });
            const hits = await client.search({ query: instruction, knowledgeBaseIds: [knowledgeBaseId], signal });
            const names = new Set();
            candidates = hits.sort((a, b) => b.score - a.score).flatMap(hit => {
                const doc = documents.find(item => item.knowledgeId === hit.knowledgeId);
                if (!doc || isReadOnly(doc.fileName) || names.has(doc.fileName)) return [];
                names.add(doc.fileName);
                return [{ fileName: doc.fileName, score: hit.score }];
            }).slice(0, 3);
            if (!candidates.length) throw failure('没有找到要修改的文档；如果是新的问题类型，可以改为新建主题', 422, 'TARGET_NOT_FOUND');
            fileName = candidates[0].fileName;
        }
        validateFileName(fileName);
        const base = await currentDocument(knowledgeBaseId, fileName, signal);
        const masked = maskImages(stripMarker(base.markdown));
        const generated = await editor.edit({ instruction: instruction + attachmentPrompt(attachments), document: masked.text, knowledgeBaseName: baseInfo.name,
            images: attachments.map(item => item.uri), signal });
        const placed = placeAttachments(restoreImages(generated.document, masked.images), attachments);
        const afterMarkdown = placed.markdown;
        const warnings = [...checkChanges(base.markdown, afterMarkdown, { source: 'instruction', knowledgeBaseName: baseInfo.name }), ...placed.warnings];
        return draftDto(await saveDraft({ knowledgeBaseId, fileName, source: 'instruction', instruction, base, afterMarkdown,
            summary: generated.summary, warnings, verifyQuestions: generated.verifyQuestions, candidates, userId }));
    }

    async function fromNewTopic({ knowledgeBaseId, instruction, topicName, images, userId, signal }) {
        if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 1000) throw failure('新主题说明需要 1 到 1000 个字', 400);
        if (topicName !== undefined && (typeof topicName !== 'string' || topicName.length > 40)) throw failure('主题名称不能超过 40 个字', 400);
        const attachments = await prepareAttachments(images, compress);
        const baseInfo = await knowledgeBase(knowledgeBaseId, signal);
        const documents = await client.listDocuments({ knowledgeBaseId, signal });
        const manual = documents.filter(doc => !isReadOnly(doc.fileName));
        const product = productPrefix(manual, baseInfo.name);
        const next = String(Math.max(0, ...manual.map(doc => Number.parseInt(doc.fileName, 10)).filter(Number.isFinite)) + 1).padStart(2, '0');
        const example = await exampleDocument(knowledgeBaseId, instruction, manual, signal);
        const generated = await editor.createTopic({ instruction: instruction + attachmentPrompt(attachments), knowledgeBaseName: baseInfo.name, example, signal,
            images: attachments.map(item => item.uri),
            existingTitles: manual.map(doc => topicTitle(doc.fileName)) });
        const title = sanitizeTitle(topicName?.trim() || generated.title);
        if (!title) throw failure('请填写有效的主题名称', 400);
        const fileName = validateFileName(`${next}-${product}-${title}.md`);
        if (documents.some(doc => doc.fileName === fileName || topicTitle(doc.fileName) === title)) throw failure('已有同名主题，请换一个主题名称', 409);
        const body = generated.body.replace(/⟦IMG \d+⟧|!\[[^\]]*\]\([^)]*\)/g, '').trim();
        const today = new Date().toISOString().slice(0, 10);
        const placed = placeAttachments(`# ${product} · ${title}\n\n> 适用产品：${product}。来源：知识库更新助手，${today} 新建。\n\n${body}\n`, attachments);
        const afterMarkdown = placed.markdown;
        const warnings = [...checkChanges('', afterMarkdown, { source: 'new_topic', knowledgeBaseName: baseInfo.name }), ...placed.warnings];
        return draftDto(await saveDraft({ knowledgeBaseId, fileName, source: 'new_topic', instruction, base: null, afterMarkdown,
            summary: generated.summary, warnings, verifyQuestions: generated.verifyQuestions, userId }));
    }

    // A style sample for the AI: the most relevant manual document, images masked, trimmed.
    async function exampleDocument(knowledgeBaseId, instruction, manual, signal) {
        if (!manual.length) return '';
        const hits = await client.search({ query: instruction, knowledgeBaseIds: [knowledgeBaseId], signal }).catch(() => []);
        const pick = manual.find(doc => hits.some(hit => hit.knowledgeId === doc.knowledgeId)) || manual[0];
        const markdown = await client.downloadDocument({ knowledgeId: pick.knowledgeId, signal });
        return maskImages(stripMarker(markdown)).text.slice(0, 3000);
    }

    async function fromFile({ knowledgeBaseId, fileName, newFileName, file, userId, signal }) {
        if (!file || !Buffer.isBuffer(file.buffer)) throw failure('请选择要上传的文件', 400);
        if (file.buffer.length > MAX_FILE_BYTES) throw failure('文件不能超过 20 MB', 413);
        if (!/\.(md|docx)$/i.test(file.originalname)) throw failure('只支持 Markdown 或 Word（docx）文件', 400);
        if (Boolean(fileName) === Boolean(newFileName)) throw failure('请选择替换文档或填写新主题名称', 400);
        const baseInfo = await knowledgeBase(knowledgeBaseId, signal);
        const target = validateFileName(fileName || newFileName);
        const base = await currentDocument(knowledgeBaseId, target, signal, { allowMissing: Boolean(newFileName) });
        if (newFileName && base) throw failure('同名主题已存在，请选择替换当前文档', 409);
        const converted = /\.docx$/i.test(file.originalname) ? await docx(file.buffer)
            : { markdown: file.buffer.toString('utf8'), warnings: [] };
        if (!converted.markdown.trim()) throw failure('上传文件没有可入库的文字内容');
        const afterMarkdown = await compress(converted.markdown, { knowledgeBaseId, fetchImage: client.fetchImage, signal });
        const warnings = [...converted.warnings, ...checkChanges(base?.markdown || '', afterMarkdown, { source: 'file', knowledgeBaseName: baseInfo.name })];
        const masked = maskImages(stripMarker(afterMarkdown));
        if (masked.images.length) warnings.push({ code: 'IMAGE_REVIEW_REQUIRED', message: '文档包含图片，请人工核对图片内容与本次修改是否一致' });
        const verifyQuestions = await editor.questions({ document: masked.text, signal });
        return draftDto(await saveDraft({ knowledgeBaseId, fileName: target, source: 'file', base, afterMarkdown,
            summary: base ? '使用上传文件替换文档' : '从上传文件创建新主题', warnings, verifyQuestions, userId }));
    }

    async function rollback(id, userId, signal) {
        const previous = await rowById(id);
        if (previous.status !== 'published' || !previous.beforeMarkdown) throw failure('这条记录没有可恢复的历史版本', 409);
        validateFileName(previous.fileName);
        await knowledgeBase(previous.knowledgeBaseId, signal);
        const base = await currentDocument(previous.knowledgeBaseId, previous.fileName, signal);
        const warnings = checkChanges(base.markdown, previous.beforeMarkdown, { source: 'rollback' });
        return draftDto(await saveDraft({ knowledgeBaseId: previous.knowledgeBaseId, fileName: previous.fileName, source: 'rollback', base,
            afterMarkdown: previous.beforeMarkdown, summary: '恢复到此次更新前的版本', warnings, verifyQuestions: previous.verifyQuestions, userId }));
    }

    async function revisions({ knowledgeBaseId, fileName }) {
        await knowledgeBase(knowledgeBaseId);
        const rows = await Revision.findAll({ where: { knowledgeBaseId, fileName }, order: [['createdAt', 'DESC'], ['id', 'DESC']], limit: 100,
            attributes: { exclude: ['afterMarkdown'] } });
        const ids = [...new Set(rows.flatMap(row => [row.createdBy, row.publishedBy]).filter(Boolean))];
        const users = ids.length ? await models.User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'displayName', 'username'] }) : [];
        const names = new Map(users.map(user => [user.id, user.displayName || user.username]));
        return rows.map(row => ({ id: String(row.id), knowledgeBaseId: row.knowledgeBaseId, fileName: row.fileName,
            source: row.source, instruction: row.instruction, status: row.status, summary: row.summary, createdAt: row.createdAt,
            publishedAt: row.publishedAt || null, createdByName: names.get(row.createdBy) || null,
            publishedByName: names.get(row.publishedBy) || null, canRollback: row.status === 'published' && Boolean(row.beforeMarkdown) }));
    }

    async function discard(id) {
        await rowById(id);
        const [count] = await Revision.update({ status: 'discarded' }, { where: { id, status: { [Op.in]: ['draft', 'failed'] } } });
        if (!count) throw failure('当前状态不能放弃，请刷新后重试', 409);
        return draftDto(await rowById(id));
    }

    async function documentContent({ knowledgeBaseId, fileName, signal }) {
        if (typeof fileName !== 'string' || !fileName) throw failure('请选择文档', 400);
        await knowledgeBase(knowledgeBaseId, signal);
        const current = await currentDocument(knowledgeBaseId, fileName, signal);
        return { fileName, markdown: stripMarker(current.markdown), readOnly: isReadOnly(fileName), updatedAt: current.updatedAt || null };
    }

    async function documents(knowledgeBaseId, signal) {
        await knowledgeBase(knowledgeBaseId, signal);
        return (await client.listDocuments({ knowledgeBaseId, signal })).map(doc => ({ fileName: doc.fileName,
            knowledgeId: doc.knowledgeId, status: doc.parseStatus === 'completed' ? 'ready' : doc.parseStatus === 'failed' ? 'failed' : 'processing',
            updatedAt: doc.updatedAt, readOnly: isReadOnly(doc.fileName) }));
    }

    return { knowledgeBase, currentDocument, rowById, saveDraft, fromInstruction, fromNewTopic, fromFile, rollback, revisions, discard, documents, documentContent,
        get: async id => draftDto(await rowById(id)), listKnowledgeBases: client.listKnowledgeBases };
}

module.exports = { createDraftService, draftDto, sha256, validateFileName, productPrefix, topicTitle, MAX_FILE_BYTES };
