'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDraftService } = require('../services/knowledgeAdmin/draftService');
const { createPublishService } = require('../services/knowledgeAdmin/publishService');
const { startInterruptedSweep } = require('../services/knowledgeAdmin/publishService');
const { fakeModels, fakeClient, ai } = require('./helpers/knowledgeAdmin');

async function setup() {
    const models = fakeModels();
    const client = fakeClient();
    const drafts = createDraftService({ models, client, ai });
    const queued = [];
    const publisher = createPublishService({ models, client, drafts, schedule: job => queued.push(job), delay: async () => {} });
    const draft = await drafts.fromInstruction({ knowledgeBaseId: 'kb', instruction: '改为500积分', userId: 1 });
    return { models, client, drafts, publisher, draft, queued };
}

test('publish verifies first, deletes the old version last and preserves the revision marker', async () => {
    const { models, client, publisher, draft } = await setup();
    const result = await publisher.start(draft.id, 1, { background: false });
    assert.equal(result.status, 'published');
    assert.equal(result.publishStage, 'completed');
    assert.equal(result.verification.filter(v => v.passed).length, 2);
    const oldDeletion = client.calls.findIndex(([op, id]) => op === 'delete' && id === 'old');
    assert.ok(oldDeletion > client.calls.findLastIndex(([op]) => op === 'search'));
    assert.equal(client.documents.has('old'), false);
    assert.match(client.documents.get(models.rows[0].newKnowledgeId).markdown, /mail-knowledge-revision:1/);
    assert.equal(models.rows[0].publishedBy, 1);
});

test('base changes and new-topic name collisions fail before upload', async () => {
    const s = await setup();
    s.client.documents.get('old').markdown += '\n后台新增规则';
    assert.match((await s.publisher.start(s.draft.id, 1, { background: false })).error, /被修改过/);
    assert.equal(s.client.calls.some(([op]) => op === 'upload'), false);
    assert.equal(s.client.documents.has('old'), true);
    const fresh = await s.drafts.fromFile({ knowledgeBaseId: 'kb', newFileName: 'new.md', file: { originalname: 'new.md', buffer: Buffer.from('# 新主题\n新文字') } });
    s.client.documents.set('collision', { knowledgeId: 'collision', fileName: 'new.md', parseStatus: 'completed', markdown: '# 冲突' });
    assert.match((await s.publisher.start(fresh.id, 1, { background: false })).error, /被修改过/);
});

test('parse failure or verification failure cleans only the new upload', async () => {
    for (const kind of ['parse', 'verify']) {
        const s = await setup();
        const get = s.client.getDocument;
        if (kind === 'parse') s.client.getDocument = async args => ({ ...await get(args), parseStatus: 'failed' });
        else s.client.search = async () => [{ knowledgeId: 'old' }];
        const result = await s.publisher.start(s.draft.id, 1, { background: false });
        assert.equal(result.status, 'failed');
        assert.equal(s.client.documents.has('old'), true);
        assert.equal(s.client.documents.size, 1);
        assert.deepEqual(s.client.calls.filter(([op]) => op === 'delete').map(([, id]) => id), ['new-1']);
    }
});

test('polling treats upstream finalizing as nonterminal and verifies distinct top3 with majority', async () => {
    const s = await setup();
    const states = ['pending', 'processing', 'finalizing', 'completed'];
    const get = s.client.getDocument;
    s.client.getDocument = async args => args.knowledgeId === 'old' ? get(args) : { parseStatus: states.shift() };
    let queries = 0;
    s.client.search = async () => ++queries === 1
        ? ['other', 'other', 'old', 'new-1'].map(knowledgeId => ({ knowledgeId })) : [{ knowledgeId: 'old' }];
    const result = await s.publisher.start(s.draft.id, 1, { background: false });
    assert.equal(result.status, 'published');
    assert.deepEqual(result.verification.map(v => v.passed), [true, false]);
    assert.equal(states.length, 0);
});

test('concurrent publish claims are rejected without starting a second job', async () => {
    const s = await setup();
    const second = await s.drafts.fromInstruction({ knowledgeBaseId: 'kb', instruction: '改为500积分' });
    assert.equal((await s.publisher.start(s.draft.id, 1)).status, 'publishing');
    await assert.rejects(s.publisher.start(second.id, 1), { statusCode: 409 });
    await assert.rejects(s.publisher.start(s.draft.id, 1), { statusCode: 409 });
    assert.equal(s.queued.length, 1);
});

test('duplicate upload conflicts never claim or delete an existing document', async () => {
    const s = await setup();
    s.client.uploadDocument = async () => { throw Object.assign(new Error('内容重复'), { statusCode: 409, data: { id: 'old' } }); };
    assert.equal((await s.publisher.start(s.draft.id, 1, { background: false })).status, 'failed');
    assert.equal(s.models.rows[0].newKnowledgeId, undefined);
    assert.equal(s.client.calls.some(([op]) => op === 'delete'), false);
});

test('verification keeps all other documents competing and rejects a target below the top3', async () => {
    const s = await setup();
    for (const id of ['a', 'b', 'c']) s.client.documents.set(id, { knowledgeId: id, fileName: `${id}.md`, parseStatus: 'completed' });
    const scopes = [];
    s.client.searchPublishedCorpus = async ({ knowledgeIds }) => {
        scopes.push(knowledgeIds);
        return ['a', 'b', 'c', 'new-1'].map(knowledgeId => ({ knowledgeId }));
    };
    const result = await s.publisher.start(s.draft.id, 1, { background: false });
    assert.equal(result.status, 'failed');
    assert.deepEqual(scopes[0].slice().sort(), ['a', 'b', 'c', 'new-1']);
    assert.equal(s.client.documents.has('old'), true);
    assert.equal(s.client.documents.has('new-1'), false);
});

test('old deletion followed by a history write failure preserves the new document', async () => {
    const s = await setup();
    const row = s.models.rows[0];
    const update = row.update;
    row.update = async values => { if (values.status === 'published') throw new Error('database temporarily down'); return update(values); };
    const result = await s.publisher.start(s.draft.id, 1, { background: false });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /新文档已保留/);
    assert.equal(s.client.documents.has('new-1'), true);
    assert.equal(s.client.documents.has('old'), false);
    assert.equal(s.client.calls.some(([op, id]) => op === 'delete' && id === 'new-1'), false);
});

test('startup sweep retains the replacement during finalizing even while the old document still exists', async () => {
    const s = await setup();
    const row = s.models.rows[0];
    Object.assign(row, { status: 'publishing', newKnowledgeId: 'new-1', publishStage: 'parsing', updatedAt: new Date(0) });
    s.client.documents.set('new-1', { knowledgeId: 'new-1' });
    assert.equal(await s.publisher.sweepInterrupted(), 1);
    assert.equal(row.status, 'failed');
    assert.equal(s.client.documents.has('new-1'), false);
    Object.assign(row, { status: 'publishing', publishStage: 'finalizing', updatedAt: new Date(0) });
    s.client.documents.set('new-1', { knowledgeId: 'new-1' });
    assert.equal(await s.publisher.sweepInterrupted(), 1);
    assert.match(row.error, /管理员检查/);
    assert.equal(s.client.documents.has('new-1'), true);
    assert.equal(s.client.documents.has('old'), true);
});

test('published waits for asynchronous old deletion to become a confirmed 404', async () => {
    const s = await setup();
    s.client.deleteDocument = async ({ knowledgeId }) => s.client.calls.push(['delete-queued', knowledgeId]);
    let polls = 0;
    const publisher = createPublishService({ models: s.models, client: s.client, drafts: s.drafts, delay: async () => {
        assert.equal(s.models.rows[0].status, 'publishing');
        assert.equal(s.models.rows[0].publishStage, 'finalizing');
        if (++polls === 2) s.client.documents.delete('old');
    } });
    assert.equal((await publisher.start(s.draft.id, 1, { background: false })).status, 'published');
    assert.equal(polls, 2);
    assert.equal(s.client.documents.has('new-1'), true);
});

test('an unconfirmed old-version delete still publishes the verified replacement with a warning', async () => {
    for (const kind of ['timeout', 'status-error']) {
        const s = await setup();
        s.client.deleteDocument = async ({ knowledgeId }) => s.client.calls.push(['delete-queued', knowledgeId]);
        const get = s.client.getDocument;
        s.client.getDocument = async args => {
            if (kind === 'status-error' && args.knowledgeId === 'old') throw Object.assign(new Error('unavailable'), { upstreamStatus: 503 });
            return get(args);
        };
        let time = 0;
        const publisher = createPublishService({ models: s.models, client: s.client, drafts: s.drafts,
            now: () => time, deleteTimeoutMs: 10, delay: async () => { time += 10; } });
        const result = await publisher.start(s.draft.id, 1, { background: false });
        assert.equal(result.status, 'published');
        assert.equal(result.error, null);
        assert.equal(result.warnings.at(-1).code, 'DELETE_PENDING');
        assert.equal(s.client.documents.has('new-1'), true);
        assert.deepEqual(s.client.calls.filter(([op]) => op === 'delete-queued'), [['delete-queued', 'old']]);
    }
});

test('a rejected old-version delete publishes with a warning and keeps both copies', async () => {
    const s = await setup();
    s.client.deleteDocument = async () => { throw Object.assign(new Error('unavailable'), { upstreamStatus: 503 }); };
    const result = await s.publisher.start(s.draft.id, 1, { background: false });
    assert.equal(result.status, 'published');
    assert.equal(result.warnings.at(-1).code, 'OLD_VERSION_REMAINS');
    assert.equal(s.client.documents.has('old'), true);
    assert.equal(s.client.documents.has('new-1'), true);
});

test('one delayed startup sweep releases recent interrupted rows after the cutoff', async () => {
    const s = await setup();
    const row = s.models.rows[0];
    row.status = 'publishing';
    let time = Date.now();
    const publisher = createPublishService({ models: s.models, drafts: s.drafts, client: s.client, now: () => time });
    let delayed;
    let unreferenced = false;
    await startInterruptedSweep(publisher, (callback, ms) => {
        delayed = callback;
        assert.equal(ms, 15 * 60_000 + 1);
        return { unref: () => { unreferenced = true; } };
    });
    assert.equal(row.status, 'publishing');
    assert.equal(unreferenced, true);
    time += 15 * 60_000 + 10;
    const active = await s.models.KnowledgeDocumentRevision.create({ status: 'publishing', updatedAt: new Date(time) });
    await delayed();
    assert.equal(row.status, 'failed');
    assert.equal(active.status, 'publishing');
});
