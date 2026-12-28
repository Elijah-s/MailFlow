const test = require('node:test');
const assert = require('node:assert/strict');
const jobs = require('../services/translationJobs');
const service = require('../services/translationService');
const { TranslationJob, sequelize } = require('../models');
const { hashTranslationText } = require('../utils/translationReuse');
const job = { id: 10, emailId: 3, executionGeneration: 7, type: 'body' };
test('late results cannot update the cache after generation ownership changed', async t => {
    const writes = [];
    t.mock.method(sequelize,'transaction', async cb => cb({ LOCK: { SHARE:'SHARE' }, afterCommit() {} }));
    t.mock.method(service._internal,'loadOperationalEmailForTranslation',async () => ({ body:'hello' }));
    t.mock.method(service,'getTargetLanguage', () => 'zh-CN');
    t.mock.method(service,'translateEmail', async input => {
        assert.equal(input.deferCache,true);
        return { sourceHash:hashTranslationText('hello'),targetLanguage:'zh-CN',translation:[{original:'hello',translated:'你好'}] };
    });
    t.mock.method(TranslationJob,'update',async (payload, options) => { writes.push([payload,options]); return [0]; });
    const cache = t.mock.method(service,'saveTranslationCache',async ()=>{});
    await jobs._runJob(job,{alreadyClaimed:true});
    assert.equal(writes.length,1);
    assert.equal(writes[0][0].status,'succeeded');
    assert.equal(writes[0][1].where.executionGeneration,7);
    assert.equal(writes[0][1].where.status,'running');
    assert.equal(cache.mock.callCount(),0);
});
test('shutdown cancels the transport and yields ownership without consuming attempts', async t => {
    const controller = new AbortController();
    t.mock.method(service,'translateEmail', async ({signal}) => { controller.abort(); signal.throwIfAborted(); });
    const writes = t.mock.method(TranslationJob,'update',async () => [1]);
    await jobs._runJob(job,{alreadyClaimed:true,signal:controller.signal});
    const [state,opts] = writes.mock.calls[0].arguments;
    assert.equal(state.status,'queued'); assert.equal(state.attempts,undefined); assert.equal(opts.where.executionGeneration,7);
});
test('a poll of an unfinished job excludes all large fields', async t => {
    const select = t.mock.method(TranslationJob,'findByPk',async () => ({status:'running'}));
    assert.equal((await jobs.getJob(1)).status,'running');
    const { attributes } = select.mock.calls[0].arguments[1];
    for (const name of ['translation','sourceText','htmlBody','body']) assert.ok(!attributes.includes(name));
});

test('status handler always verifies the owning mailbox and avoids body reads before success', async t => {
    const { Email } = require('../models');
    const { findRoute } = require('./helpers/routeStack');
    const route = findRoute(require('../routes/ai'), 'get', '/translate/jobs/:jobId').route;
    const handler = route.stack.at(-1).handle;
    for (const status of ['queued','running','retrying','failed']) {
        const read = t.mock.method(jobs,'getJob',async () => ({ ...job,status }));
        const load = t.mock.method(Email,'findByPk',async () => ({id:3,accountId:7,MailAccount:{id:7,removedAt:null}}));
        let result;
        await handler({params:{jobId:10}}, {set(){},status(){return this;},json(value){result=value;}});
        assert.equal(result.status,status);
        assert.deepEqual(load.mock.calls[0].arguments[1].attributes,['id','accountId']);
        assert.deepEqual(load.mock.calls[0].arguments[1].include[0].attributes,['id','removedAt']);
        read.mock.restore();load.mock.restore();
    }
});
