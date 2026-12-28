const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {Email} = require('../models');
const {findRoute} = require('./helpers/routeStack');
const handler = findRoute(require('../routes/api'),'get','/emails/:id/thread').route.stack.at(-1).handle;
const seed = {id:4,accountId:7,receivedAt:new Date(3000),direction:'incoming'};
const member = {...seed,id:3,receivedAt:new Date(2000),isRead:false,body:'private body',htmlBody:'private html',attachments:[{path:'/api/uploads/sample.png'}]};
async function call(query) {
    const res={code:200,status(n){this.code=n;return this;},json(body){this.body=body;}};
    await handler({params:{id:'4'},query},res);
    return res;
}
test('directory never probes attachments or exposes large columns, item is read-only and account scoped',async t=>{
    const probe=t.mock.method(fs.promises,'access',async()=>{});
    t.mock.method(Email,'findByPk',async()=>seed);
    t.mock.method(Email,'findAll',async opts=>opts.raw ? [{id:3,textPrefix:'This is the previous message for a quote'}] : [seed,member,{...member,id:9,accountId:8}]);
    const load=t.mock.method(Email,'findOne',async opts=>{
        assert.deepEqual(opts.where,{id:3,accountId:7});
        assert.equal(opts.include[0].where.removedAt,null);
        return member;
    });
    const summary=await call({view:'summary'});
    assert.equal(summary.body.count,2);
    assert.equal(probe.mock.callCount(),0);
    assert.doesNotMatch(JSON.stringify(summary.body),/private|sample.png/);
    for(const itemId of ['9','6','3x','03','-1',['3'],undefined]) assert.equal((await call({view:'item',itemId})).code,404);
    assert.equal(load.mock.callCount(),0);
    const item=await call({view:'item',itemId:'3'});
    assert.equal(item.body.isRead,false);
    assert.equal(probe.mock.callCount(),1);
    load.mock.mockImplementation(async()=>null);
    assert.equal((await call({view:'item',itemId:'3'})).code,404);
});

test('50-message directory avoids attachment probes, suppresses body fields and rejects a missing seed',async t=>{
    const probe=t.mock.method(fs.promises,'access',async()=>{});
    const source=t.mock.method(Email,'findByPk',async()=>seed);
    const rows=Array.from({length:50},(_,i)=>({...member,id:i+1,body:'body'.repeat(1000),htmlBody:'rich'.repeat(2000)}));
    t.mock.method(Email,'findAll',async opts => opts.raw ? rows.map(row=>({id:row.id,textPrefix:row.body})) : rows);
    const summary=await call({view:'summary'});
    assert.equal(summary.body.count,50);
    assert.equal(probe.mock.callCount(),0);
    assert.ok(JSON.stringify(summary.body).length<JSON.stringify(rows).length*0.3);
    source.mock.mockImplementation(async()=>null);
    assert.equal((await call({view:'item',itemId:'3'})).code,404);
});
