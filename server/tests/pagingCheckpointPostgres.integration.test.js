const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = process.env.DB_NAME === 'mail_paging_fixture' && process.env.DB_HOST === '127.0.0.1'
    && process.env.NODE_ENV === 'test' && Boolean(process.env.MAIL_TEST_ROOT);
test('PostgreSQL 15 real mail routes, claim fencing and persisted classification retry', {skip:!fixture}, async t => {
    const models = require('../models');
    const {sequelize, Email, MailAccount, User, ReplySuggestion, ReplySuggestionSettings,
        KnowledgeMailboxSource, EmailCategory, DisputeQueryLog} = models;
    t.after(()=>sequelize.close());
    const [[db]]=await sequelize.query('SELECT current_database() AS name, current_setting(\'server_version_num\')::int AS version');
    assert.equal(db.name,'mail_paging_fixture'); assert.equal(Math.floor(db.version/10000),15);
    const [[tables]]=await sequelize.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'");
    assert.equal(tables.n,0);
    for (const model of [MailAccount,User,Email,ReplySuggestionSettings,KnowledgeMailboxSource,EmailCategory,DisputeQueryLog,ReplySuggestion]) {
        const columns = Object.entries(model.rawAttributes).filter(([name,attr])=>attr.type.key!=='VIRTUAL' && !['generationCheckpoint','executionGeneration'].includes(name));
        const sql = columns.map(([name,attr])=>'"'+(attr.field || name)+'" '+(attr.type.key==='ENUM'?'TEXT':attr.type.toSql())+(name==='id'?' PRIMARY KEY':''));
        await sequelize.query('CREATE TABLE "'+model.tableName+'" ('+sql.join(',')+')');
    }
    await sequelize.query('CREATE TABLE "SenderNotes" ("accountId" int,"normalizedSenderEmail" text,note text)');
    await sequelize.query(`INSERT INTO "MailAccounts"(id,email,"isActive") VALUES(7,'agent@example.invalid',true);
        INSERT INTO "Emails"(id,"messageId","accountId",folder,direction,"from","to",subject,"receivedAt","isRead",status,"isReplied","assignedTo",body)
        SELECT n,'msg-'||n,7,'INBOX','incoming','client'||n||'@example.invalid','agent@example.invalid','Question',
            date_trunc('milliseconds',now())-interval '1 hour'-(n/5)*interval '1 second',CASE WHEN n%3=0 THEN NULL ELSE n%3=1 END,'assigned',false,17,'How do I sign in?'
        FROM generate_series(1,1000) n;
        CREATE INDEX fixture_account_folder ON "Emails"("accountId",folder,"receivedAt" DESC);
        ANALYZE "Emails";`);
    const {acquireAdvisorySharedLock,tryAcquireAdvisoryLock}=require('../services/dbLocks');
    const pool=models.sourceMutationSequelize;
    t.after(()=>pool.close());
    const readers=await Promise.all([1,2].map(()=>acquireAdvisorySharedLock(pool,'fixture:account:7')));
    try {
        assert.equal((await tryAcquireAdvisoryLock(pool,'fixture:account:7')).acquired,false);
        const [[probe]]=await sequelize.query('SELECT 1 AS ok');
        assert.equal(probe.ok,1);
        await readers.shift().release();
        assert.equal((await tryAcquireAdvisoryLock(pool,'fixture:account:7')).acquired,false);
    } finally {await Promise.all(readers.map(lock=>lock.release()));}
    const removal=await tryAcquireAdvisoryLock(pool,'fixture:account:7');
    assert.equal(removal.acquired,true);await removal.release();
    console.log('PostgreSQL shared reader contention, exclusive mailbox removal and business pool passed');
    const api = require('../routes/api');
    const {findRoute} = require('./helpers/routeStack');
    const history = [];
    sequelize.options.logging = sql=>{if (/SELECT .*FROM "Emails" AS "Email"/s.test(sql)) history.push(sql);};
    async function fetchPage(path,query) {
        const res={code:200,status(code){this.code=code;return this;},json(body){this.body=body;}};
        await findRoute(api,'get',path).route.stack.at(-1).handle({user:{id:17},params:{id:'1'},query},res);
        assert.equal(res.code,200,JSON.stringify(res.body));return res.body;
    }
    for (const path of ['/emails','/emails/my-tasks','/emails/search']) {
        let baseline;
        for (const light of [false,true]) {
            history.length=0;
            let cursor;
            const ids=[];
            for(let i=0;i<10;i++) {
                const page=await fetchPage(path,{limit:'100',accountId:'7',folder:'INBOX',...(cursor?{cursor}:{}),...(light?{includeCounts:'0'}:{})});
                if (!light || i===0) assert.equal(page.count,1000);
                else assert.equal('count' in page,false);
                cursor=page.nextCursor; ids.push(...page.results.map(row=>row.id));
            }
            assert.equal(cursor,null);assert.equal(new Set(ids).size,1000);
            if (light) assert.deepEqual(ids,baseline); else baseline=ids;
            console.log(path,light?'light':'full',history.length,'queries');
            assert.equal(history.length,path==='/emails/search'?(light?11:20):(light?12:30));
        }
    }
    const [plan] = await sequelize.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT id FROM "Emails" WHERE "accountId"=7 AND folder='INBOX' ORDER BY "receivedAt" DESC,id DESC LIMIT 101`);
    console.log('fixture plan',plan[0]['QUERY PLAN'][0].Plan['Node Type'],plan[0]['QUERY PLAN'][0]['Execution Time'],'ms');
    await sequelize.query(`UPDATE "Emails" SET "replyTo"=1,"isRead"=false WHERE id=2`);
    const directory=await fetchPage('/emails/:id/thread',{view:'summary'});
    assert.ok(directory.results.some(item=>item.id===2));
    assert.equal((await fetchPage('/emails/:id/thread',{view:'item',itemId:'2'})).isRead,false);
    await sequelize.query(`INSERT INTO "ReplySuggestions" (id,"accountId","emailId",status,attempts,"notBefore","customerKey") VALUES (1,7,1,'pending',0,now()-interval '5 minutes','client1@example.invalid')`);
    const migration = require('../migrations/20261218130200-reply-suggestion-checkpoint');
    for(let n=0;n<2;n++) await sequelize.transaction(transaction=>migration.up({sequelize,transaction}));
    const original=await ReplySuggestion.findByPk(1);
    assert.equal(original.executionGeneration,0);assert.equal(original.generationCheckpoint,null);
    await sequelize.query(`INSERT INTO "ReplySuggestionSettings" ("accountId","suggestionsEnabled","dailyCap") VALUES (7,true,200)`);
    await KnowledgeMailboxSource.create({id:1,accountId:7,enabled:true,knowledgeBaseIds:['kb']});
    await sequelize.query(`INSERT INTO "EmailCategories"(id,name,"isActive") VALUES (1,'account',true)`);
    const {createWorker}=require('../services/replySuggestions/worker');
    const {createPipeline}=require('../services/replySuggestions/pipeline');
    const stages=[];
    const pipeline=createPipeline({models,catalog:{get:async()=>''},getThreadSummary:async()=>null,findCases:async()=>[],searchClient:{search:async()=>[]},
        generate:async({stage})=>{
            stages.push(stage);
            if(stage==='issues')return {text:'{"issues":["登录"]}'};
            if(stage==='draft')return {text:'{"caseType":"knowledge","replyZh":"请登录"}'};
            if(stages.length===3)throw Object.assign(new Error('fixture timeout'),{retryable:true});
            return {text:'{"category":"account","risk":"low","confidence":0.8}'};
        }});
    let time=new Date();
    const worker=()=>createWorker({models,pipeline:pipeline.run,enabled:()=>true,now:()=>time});
    await worker().runOnce();
    const pending=await original.reload();
    assert.equal(pending.status,'pending');assert.ok(pending.generationCheckpoint);assert.equal(pending.chineseAnswer,null);
    time=new Date(+time+60000);
    await Promise.all([worker().runOnce(),worker().runOnce()]);
    const done=await original.reload();
    assert.deepEqual(stages,['issues','draft','classify','classify']);
    assert.equal(done.status,'ready');assert.equal(done.executionGeneration,2);assert.equal(done.generationCheckpoint,null);
    const [stale]=await ReplySuggestion.update({status:'failed'},{where:{id:1,status:'running',executionGeneration:1}});
    assert.equal(stale,0);
});
