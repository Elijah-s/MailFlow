const {fixture,initialize}=require('./helpers/historyFixture');
const test=require('node:test');
const assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks');
const {archive}=require('../scripts/archive-email-history');
const history=require('../services/historyProjection');
test('10k search and archive contracts, 100k PostgreSQL plans',{skip:!fixture,timeout:240000},async t=>{
    const {sequelize:db,Email}=await initialize(t);
    const {executeEmailSearch:search}=require('../services/emailSearchQueryService');
    const insert=async(a,b)=>db.query(`INSERT INTO "Emails" (id,"accountId",folder,direction,"from","to",subject,body,"receivedAt","isRead","isReplied","hasAttachment",status)
        SELECT n,CASE WHEN n%101=0 THEN 9 WHEN n%4=0 THEN 8 ELSE 7 END,CASE WHEN n%11=0 THEN 'Archive' ELSE 'INBOX' END,
        CASE WHEN n%17=0 THEN 'outgoing' ELSE 'incoming' END, 'client'||n||'@example.invalid','team@example.invalid',
        CASE WHEN n%31=0 THEN '中文' ELSE 'Support' END,repeat('reply ',CASE WHEN n%200=0 THEN 1024 ELSE 20 END),
        '2026-12-18 00:00:00+08'::timestamptz-(n/5)*interval '2 hours',false,false,n%10=0,'assigned'
        FROM generate_series($1::int,$2::int)n`,{bind:[a,b]});
    await insert(1,10000);
    await db.query(`INSERT INTO "SenderNotes" VALUES (7,'client1@example.invalid','one%_test');
        CREATE INDEX account_folder_received ON "Emails"("accountId",folder,"receivedAt" DESC);
        CREATE INDEX received ON "Emails"("receivedAt"); CREATE INDEX sender_lookup ON "SenderNotes"("accountId","normalizedSenderEmail");`);
    await require('../migrations/20260717120000-create-email-address-search-index').up({sequelize:db});
    const base={folder:'INBOX',accountId:'7',limit:25};
    const first=await search(base,{userId:1});
    const next=await search({...base,cursor:first.nextCursor,includeCounts:'0'},{userId:1});
    assert.equal(next.count,undefined);
    assert.deepEqual(next.results.map(x=>x.id),(await search({...base,offset:25})).results.map(x=>x.id));
    await assert.rejects(search({...base,cursor:first.nextCursor},{userId:2}));
    for(const [query,positive] of [[{q:'中文'},true],[{q:'one%_test',mode:'address'},true],[{q:'%',mode:'address'},true],[{q:'cl',mode:'address'},true],[{q:'CLIENT1@',mode:'address'},true],[{accountId:9},false],[{folder:'Archive'},true],[{hasAttachment:'true',isRead:'false'},true],[{dateFrom:'2026-12-17',dateTo:'2026-12-18'},true],[{q:'absent.invalid'},false]]){
        const r=await search(query);assert.equal(r.count>0,positive,JSON.stringify(query));
        assert.ok(r.results.every(x=>x.accountId!==9 && !('body' in x.dataValues)));
    }
    const opts={mode:'copy',batch:'pilot',through:20};
    await assert.rejects(archive(db,opts),/HISTORY_PROTECTED/);
    process.env.MAIL_HISTORY_COPY_ENABLED='true';process.env.MAIL_HISTORY_READ_ENABLED='true';
    assert.equal((await archive(db,opts)).count,20);
    await archive(db,{...opts,mode:'audit'});
    const mail=await Email.findByPk(1);
    assert.ok(await history.select(mail,'archive'));
    assert.equal(await history.select({...mail.toJSON(),body:'drift'},'archive'),undefined);
    await archive(db,{...opts,mode:'deactivate'});
    assert.equal(await history.select(mail,'archive'),undefined);
    const older=await search({...base,historyBefore:'2026-12-01'});
    assert.ok(older.count && older.results.every(x=>+x.receivedAt<Date.parse('2026-12-01T00:00:00+08:00')));
    console.log('PASS 10000 mail behavior and history copy/audit/fallback/deactivate');
    await insert(10001,100000);await db.query('ANALYZE "Emails";ANALYZE "SenderNotes"');
    const captured=[];
    const original=db.query.bind(db);
    db.query=(sql,options)=>{if(typeof sql==='string' && sql.startsWith('SELECT'))captured.push([sql,options.bind]);return original(sql,options);};
    const cases={address:{mode:'address',q:'notfound@example.invalid'},keyword:{q:'中文'},first:base,deep:{...base,offset:10000},cursor:{...base,cursor:first.nextCursor,includeCounts:'0'}};
    const queries={};
    for(const [k,q] of Object.entries(cases)) {
        captured.length=0;await search(q,k==='cursor'?{userId:1}:{});
        assert.ok(captured.length>=1);
        queries[k]=captured.slice();
    }
    db.query=original;
    for(const phase of ['existing','candidate']) {
        if(phase==='candidate')await db.query('CREATE INDEX CONCURRENTLY fixture_candidate ON "Emails"("accountId",folder,"receivedAt" DESC,id DESC)');
        const throughput=[];
        for(let run=0;run<3;run++) {
            const tx=await db.transaction();const begin=performance.now();
            try {await db.query('INSERT INTO "Emails" (id,"accountId",folder,"receivedAt") SELECT n,7,\'INBOX\',now() FROM generate_series(100001,101000)n',{transaction:tx});}
            finally {throughput.push(Math.round(1000000/(performance.now()-begin)));await tx.rollback();}
        }
        console.log(phase,'100000 rows, write rows/sec',throughput.join(','));
        for(const [k,items] of Object.entries(queries)) {
            const timings=[];const plans=[];
            for(const [sql,bind] of items){
                const [[row]]=await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,{bind});
                const plan=row['QUERY PLAN'][0];const nodes=[];
                function visit(n){if(n['Index Name']||n['Relation Name']==='Emails') nodes.push(n['Index Name']||n['Node Type']);for(const child of n.Plans||[])visit(child);}
                visit(plan.Plan);plans.push({ms:plan['Execution Time'],blocks:plan.Plan['Shared Hit Blocks'],nodes});
            }
            for(let run=0;run<30;run++) {
                const start=performance.now();await Promise.all(items.map(([sql,bind])=>db.query(sql,{bind})));timings.push(performance.now()-start);
            }
            timings.sort((a,b)=>a-b);
            console.log(phase,k,'P50',timings[14].toFixed(2),'P95',timings[28].toFixed(2),JSON.stringify(plans));
            if (k==='address')assert.ok(timings[28]<500);
        }
    }
});
