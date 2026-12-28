'use strict';

const { Op } = require('sequelize');
const { failure } = require('./errors');
const { compressImages } = require('./images');
const { withMarker } = require('./markdownImages');
const { draftDto } = require('./draftService');

function createPublishService({ models = require('../../models'), drafts, client = require('./weknoraWriteClient'), compress = compressImages,
    delay = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, schedule = setImmediate, pollMs = 3000,
    parseTimeoutMs = 600_000, deleteTimeoutMs = 60_000 } = {}) {
    const Revision = models.KnowledgeDocumentRevision;

    async function cleanup(knowledgeId) {
        if (!knowledgeId) return true;
        try {
            await client.deleteDocument({ knowledgeId });
            await waitForDeletion(knowledgeId);
            return true;
        }
        catch (error) {
            if (error.upstreamStatus === 404) return true;
            console.error('[Knowledge Admin] New upload cleanup failed:', knowledgeId, error.message);
            return false;
        }
    }

    async function waitForDeletion(knowledgeId) {
        const deadline = now() + deleteTimeoutMs;
        while (now() < deadline) {
            try { await client.getDocument({ knowledgeId }); }
            catch (error) {
                if (error.upstreamStatus === 404) return;
                throw error;
            }
            await delay(pollMs);
        }
        throw failure('文档删除尚未确认，请管理员检查知识库与发布记录');
    }

    async function removeOldVersion(knowledgeId) {
        try {
            await client.deleteDocument({ knowledgeId });
        } catch (error) {
            if (error.upstreamStatus === 404) return null;
            console.error('[Knowledge Admin] Old version delete failed:', knowledgeId, error.message);
            return { code: 'OLD_VERSION_REMAINS', message: '旧版本删除失败，知识库中暂时有两份同名文档，请在 WeKnora 后台删除旧版' };
        }
        try {
            await waitForDeletion(knowledgeId);
            return null;
        } catch (error) {
            console.error('[Knowledge Admin] Old version delete not confirmed:', knowledgeId, error.message);
            return { code: 'DELETE_PENDING', message: '旧版本正在后台删除；若长时间仍显示两份同名文档，请在 WeKnora 后台删除旧版' };
        }
    }

    async function waitForParse(knowledgeId) {
        const deadline = now() + parseTimeoutMs;
        while (now() < deadline) {
            const document = await client.getDocument({ knowledgeId });
            if (document.parseStatus === 'completed') return;
            if (document.parseStatus === 'failed') throw failure('新文档解析失败，原文档已保留');
            if (!['pending', 'processing', 'finalizing'].includes(document.parseStatus)) throw failure('新文档解析状态异常，原文档已保留');
            await delay(pollMs);
        }
        throw failure('新文档解析超时，原文档已保留');
    }

    async function verify(row) {
        if (!Array.isArray(row.verifyQuestions) || !row.verifyQuestions.length) throw failure('草稿缺少验证问题，请重新生成');
        const documents = await client.listDocuments({ knowledgeBaseId: row.knowledgeBaseId });
        const knowledgeIds = [...new Set(documents.map(document => document.knowledgeId).filter(id => id !== row.baseKnowledgeId))];
        if (!knowledgeIds.includes(row.newKnowledgeId)) throw failure('新文档尚未出现在知识库列表，原文档已保留');
        const verification = [];
        for (const question of row.verifyQuestions) {
            const hits = await client.searchPublishedCorpus({ query: question, knowledgeIds });
            const hitKnowledgeIds = [...new Set(hits.map(hit => hit.knowledgeId))].slice(0, 3);
            verification.push({ question, hitKnowledgeIds, passed: hitKnowledgeIds.includes(row.newKnowledgeId) });
        }
        await row.update({ verification });
        if (verification.filter(item => item.passed).length < Math.ceil(verification.length / 2)) {
            throw failure('新文档检索验证未通过，原文档已保留');
        }
    }

    async function run(id) {
        const row = await drafts.rowById(String(id));
        if (row.status !== 'publishing') return draftDto(row);
        let uploadedId = row.newKnowledgeId;
        try {
            const current = await drafts.currentDocument(row.knowledgeBaseId, row.fileName, undefined, { allowMissing: !row.baseSha256 });
            if (row.baseSha256 ? current?.sha256 !== row.baseSha256 : Boolean(current)) {
                throw failure('文档在生成草稿后被修改过，请重新生成', 409);
            }
            if (current && current.knowledgeId !== row.baseKnowledgeId) await row.update({ baseKnowledgeId: current.knowledgeId });
            const markdown = await compress(row.afterMarkdown, { knowledgeBaseId: row.knowledgeBaseId, fetchImage: client.fetchImage });
            const uploaded = await client.uploadDocument({ knowledgeBaseId: row.knowledgeBaseId, fileName: row.fileName, markdown: withMarker(markdown, row.id) });
            uploadedId = uploaded.knowledgeId;
            await row.update({ newKnowledgeId: uploadedId, publishStage: 'parsing' });
            await waitForParse(uploadedId);
            await row.update({ publishStage: 'verifying' });
            await verify(row);
            // DELETE only queues an upstream task. From this durable boundary onward, never clean up the replacement.
            await row.update({ publishStage: 'finalizing' });
            // The replacement is verified and live; an unconfirmed old-version delete is a warning, not a failed publish.
            const warning = row.baseKnowledgeId ? await removeOldVersion(row.baseKnowledgeId) : null;
            await row.update({ status: 'published', publishStage: 'completed', publishedAt: new Date(now()), error: null,
                ...(warning ? { warnings: [...(row.warnings || []), warning] } : {}) });
        } catch (error) {
            console.error('[Knowledge Admin] Publish failed:', row.id, error.message);
            let message = error.statusCode ? error.message : '入库失败，请稍后重新生成';
            if (row.publishStage === 'finalizing') {
                message = '新文档已保留，但最终入库记录未完成，请管理员检查知识库与发布记录';
            } else if (!await cleanup(uploadedId)) {
                message += '；新上传文档清理失败，请管理员检查知识库';
            }
            await row.update({ status: 'failed', error: message });
        } finally {
            require('../knowledgeQa/catalog').invalidateCatalog(row.knowledgeBaseId);
            const shared=require('../sharedState');
            if (shared.split()) await shared.put('catalog-revision',require('node:crypto').randomUUID(),86400000);
        }
        return draftDto(row);
    }

    async function start(id, userId, { background = true } = {}) {
        await drafts.rowById(id);
        let count;
        try {
            [count] = await Revision.update({ status: 'publishing', publishStage: 'uploading', publishedBy: userId ?? null, error: null },
                { where: { id, status: 'draft' } });
        } catch (error) {
            if (error.name === 'SequelizeUniqueConstraintError') throw failure('这篇文档正在入库，请稍候', 409);
            throw error;
        }
        if (!count) throw failure('草稿状态已变化，请刷新后重试', 409);
        const dto = await drafts.get(id);
        if (!background) return run(id);
        schedule(() => { run(id).catch(error => console.error('[Knowledge Admin] Publish record update failed:', id, error.message)); });
        return dto;
    }

    async function sweepInterrupted() {
        const rows = await Revision.findAll({ where: { status: 'publishing', updatedAt: { [Op.lt]: new Date(now() - 15 * 60_000) } } });
        for (const row of rows) {
            let message = '入库过程被中断，请重新发布';
            if (row.publishStage === 'finalizing') {
                message = '入库完成阶段被中断，新文档已保留，请管理员检查知识库与发布记录';
            } else if (!await cleanup(row.newKnowledgeId)) {
                message += '；新上传文档清理失败，请管理员检查知识库';
            }
            await row.update({ status: 'failed', error: message });
            require('../knowledgeQa/catalog').invalidateCatalog(row.knowledgeBaseId);
            const shared=require('../sharedState');
            if (shared.split()) await shared.put('catalog-revision',require('node:crypto').randomUUID(),86400000);
        }
        return rows.length;
    }

    return { start, run, sweepInterrupted };
}

async function startInterruptedSweep(publisher, setTimer = setTimeout) {
    await publisher.sweepInterrupted();
    // A fast restart can leave recent rows below the cutoff; revisit once after they age out.
    const timer = setTimer(() => publisher.sweepInterrupted().catch(error => {
        console.error('[Knowledge Admin] Interrupted publish sweep failed:', error.message);
    }), 15 * 60_000 + 1);
    timer.unref?.();
    return timer;
}

module.exports = { createPublishService, startInterruptedSweep };
