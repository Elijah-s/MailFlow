const test=require('node:test');
const assert=require('node:assert/strict');
const {scheduleBackground}=require('../services/backgroundSchedules');
test('staggered schedules isolate a stalled inbox and drain on shutdown',async()=>{
    const jobs={}, calls=[];
    let release;
    const schedules=scheduleBackground({cron:{schedule(expr,fn){jobs[expr.split(' ')[0]]=fn;return {stop(){}};}},
        sync:()=>new Promise(done=>{calls.push('sync');release=done;}),translation:()=>calls.push('translation'),
        summary:()=>{calls.push('summary');throw new Error('fixture');},logger:{info(){},error(){}}});
    const first=jobs['0,30']();jobs['0,30']();
    await jobs['5,35']();await jobs['10,40']();await jobs['10,40']();
    schedules.stop();jobs['5,35']();release();await schedules.drain();await first;
    assert.deepEqual(calls,['sync','translation','summary','summary']);
});
test('serialized folder progress preserves independent writers and rejects corrupt input',async t=>{
    const methods=require('../services/imapSync/folderStateMethods');
    const fs=require('node:fs/promises');
    const {SYNC_STATE_PATH}=require('../services/imapSync/shared');
    assert.ok(SYNC_STATE_PATH.startsWith(process.env.MAIL_TEST_ROOT+'/'));
    const instance={...methods};
    await Promise.all(Array.from({length:100},(_,i)=>instance.saveFolderSyncState(i%2,'part'+i,{latestSeqSynced:i})));
    const state=await instance.loadSyncState();
    for(let i=0;i<100;i++)assert.equal(state.accounts[i%2].folders['part'+i].latestSeqSynced,i);
    await fs.writeFile(SYNC_STATE_PATH,'{');
    await assert.rejects(instance.saveFolderSyncState(1,'INBOX',{}));
    assert.equal(await fs.readFile(SYNC_STATE_PATH,'utf8'),'{');
    t.after(()=>fs.rm(SYNC_STATE_PATH,{force:true}));
});

test('fallback runs at most two accounts and releases the batch after all work settles',async t=>{
    const {MailAccount}=require('../models');
    const {syncAllAccounts}=require('../services/imapSync/accountSyncMethods');
    t.mock.method(MailAccount,'findAll',async()=>Array.from({length:8},(_,id)=>({id:id+1})));
    for(const limit of [2,1]) {
        if(limit===1)process.env.IMAP_FALLBACK_ACCOUNT_CONCURRENCY='1';
        let active=0,peak=0;const calls=[];
        const target={_shouldYieldMaintenanceForRealtime:()=>false,_recordMaintenanceAttempt(){},enqueueMissingBodies:async()=>{},
            async syncAccount(account){calls.push(account.id);peak=Math.max(++active,peak);await new Promise(done=>setImmediate(done));active--;if(account.id===3)throw new Error('fixture');}};
        await syncAllAccounts.call(target,{_skipDistributedLock:true});
        assert.equal(calls.length,8);assert.equal(peak,limit);assert.equal(active,0);assert.equal(target.syncInProgress,false);
    }
    delete process.env.IMAP_FALLBACK_ACCOUNT_CONCURRENCY;
});

test('exclusive attachment writes and streamed hashes preserve original content',async t=>{
    const fs=require('node:fs/promises');
    const io=require('../services/imapSync/attachmentIO');
    const file=require('node:path').join(process.env.MAIL_TEST_UPLOADS,'large.bin');
    const bytes=Buffer.alloc(8*1024*1024,63);
    await io.writeNew(file,bytes);
    await assert.rejects(io.writeNew(file,Buffer.from('new')),{code:'EEXIST'});
    let ticked=false;
    setImmediate(()=>{ticked=true;});
    const hash=await io.digest(bytes);
    assert.equal(ticked,true);
    assert.equal((await io.fileDigest(file)).sha256,hash);
    assert.equal(hash,require('node:crypto').createHash('sha256').update(bytes).digest('hex'));
    await fs.symlink(file,file+'.link');
    await assert.rejects(io.fileDigest(file+'.link'));
    let peak=0,active=0;
    await Promise.all(Array.from({length:8},()=>io.limited(async()=>{
        peak=Math.max(peak,++active);await new Promise(done=>setImmediate(done));active--;
    })));
    assert.equal(peak,2);
    t.after(()=>fs.unlink(file+'.link'));
});
