const test=require('node:test');
const assert=require('node:assert/strict');
const contracts='../../client/src/testFixtures/contracts/';
const models=require('../models');
const {findRoute}=require('./helpers/routeStack');
const {emailPaging}=require('../services/emailPaging');
test('a counted page and cursor continuation follow the shared wire shape',()=>{
    const {first,next}=require(contracts+'mail-pages.json');
    const rows=[2,1].map(id=>({id,receivedAt:new Date()}));
    const page=emailPaging({limit:1},['contract']).page(rows,2);
    const part=emailPaging({limit:1,cursor:page.nextCursor,includeCounts:'0'},['contract']).page([rows[1]]);
    const ids = result=>result.results.map(({id})=>({id}));
    assert.deepEqual({...page,results:ids(page),nextCursor:page.nextCursor && 'more',unreadCount:1},first);
    assert.deepEqual({...part,results:ids(part)},next);
});
test('real status handler keeps a running translation light',async t=>{
    const job=require(contracts+'translation-jobs.json');
    const handler=findRoute(require('../routes/ai'),'get','/translate/jobs/:jobId').route.stack.at(-1).handle;
    t.mock.method(require('../services/translationJobs'),'getJob',async()=>({id:10,emailId:3,type:'body',status:'running'}));
    t.mock.method(models.Email,'findByPk',async()=>({id:3,accountId:1,MailAccount:{id:1,removedAt:null}}));
    let result;
    await handler({params:{jobId:10}},{set(){},status(){return this;},json(data){result=data;}});
    for(const [k,v] of Object.entries(job))assert.deepEqual(result[k],v,k);
});
test('membership read shares one authorization snapshot for thirty groups',async t=>{
    const {sequelize,PersonnelGroup,PersonnelAuthorizationControl}=models;
    const tx={};
    t.mock.method(sequelize,'transaction',async cb=>cb(tx));
    t.mock.method(sequelize,'query',async (_sql,opts)=>{assert.equal(opts.transaction,tx);return [[]];});
    t.mock.method(PersonnelAuthorizationControl,'findByPk',async (_id,opts)=>{assert.equal(opts.transaction,tx);return {revision:'9007199254740993'};});
    const read=t.mock.method(PersonnelGroup,'findAll',async opts=>{assert.equal(opts.transaction,tx);return Array.from({length:30},(_,i)=>({id:i+17,version:2,memberships:[]}));});
    const result=await require('../authorization/personnelAuthorizationService').listAllGroupMembers();
    assert.equal(read.mock.callCount(),1);assert.equal(result.groups.length,30);
    assert.deepEqual({...result,groups:result.groups.slice(0,1)},require(contracts+'personnel-members.json'));
});
