const test=require('node:test');
const assert=require('node:assert/strict');
const {spawn,spawnSync}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const fixture=process.env.MAIL_TEST_ROOT && process.env.DB_NAME==='mail_batch4_fixture' && process.env.DB_HOST==='127.0.0.1' && process.env.NODE_ENV==='test';
test('all -> split, ownership loss, takeover and all rollback',{skip:!fixture,timeout:100000},async t=>{
    const {sequelize,User}=require('../models');
    const commands=require('../services/backgroundCommands');
    const children=[];
    t.after(async()=>{ for(const c of children) if(c.exitCode===null)c.kill('SIGKILL'); await sequelize.close(); });
    await sequelize.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    // Ensure legacy optional tables exist if needed by test setup.
    sequelize.addHook('afterBulkSync',async()=>sequelize.query('CREATE TABLE IF NOT EXISTS "DraftReplies" (id integer primary key)'));
    await require('../scripts/bootstrap-development-database').bootstrapDevelopmentDatabase({admin:{username:'fixture',password:require('node:crypto').randomUUID()}});
    const user=await User.findOne();
    const net=require('node:net');
    const probe=net.createServer();
    await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
    const port=probe.address().port;
    await new Promise(resolve=>probe.close(resolve));
    const start=role=>{
        const child=spawn(process.execPath,['--require',require.resolve('./helpers/testIsolation'),require.resolve('../index')],{env:{...process.env,PROCESS_ROLE:role,DISABLE_SCHEDULED_TASKS:'false',PORT:String(port)},stdio:['ignore','pipe','pipe']});
        children.push(child);child.log='';
        for(const stream of [child.stdout,child.stderr])stream.on('data',d=>{child.log+=d;});
        return child;
    };
    async function until(c,check,exiting=false){
        for(let i=0;i<100;i++){
            if(await check())return;
            if(!exiting && c.exitCode!==null)break;
            await delay(150);
        }
        throw Error(c.log.slice(-1800));
    }
    const ready=()=>fetch('http://127.0.0.1:'+port+'/api/ready').then(r=>r.ok,()=>false);
    const stop=async c=>{c.kill('SIGTERM');await until(c,()=>c.exitCode!==null,true);assert.equal(c.exitCode,0,c.log.slice(-700));};
    const all=start('all'); await until(all,ready); await stop(all);
    const worker=start('worker');await until(worker,()=>worker.log.includes('without public HTTP'));
    assert.equal(await ready(),false);
    assert.equal(spawnSync(process.execPath,[require.resolve('../scripts/check-runtime-health'),String(worker.pid)]).status,0);
    const web=start('web');await until(web,ready);
    const rival=start('worker');await until(rival,()=>rival.exitCode!==null,true);
    assert.match(rival.log,/WORKER_ALREADY_RUNNING/);
    await assert.rejects(sequelize.transaction(async transaction=>{
        await commands.submit('sync',{},user.id,'aborted',transaction);
        throw Error('synthetic rollback');
    }),/synthetic rollback/);
    const [[before]]=await sequelize.query('SELECT count(*)::int AS n FROM mail_commands');
    assert.equal(before.n,0);
    const id=await commands.submit('sync',{},user.id,'unique');
    assert.equal(await commands.submit('sync',{},user.id,'unique'),id);
    await commands.wait(id,null,8000);
    assert.equal(typeof (await commands.status('sync')).inProgress,'boolean');
    process.env.PROCESS_ROLE='web';
    const state=require('../services/sharedState');const gateway=require('../services/aiProviderGateway');
    assert.deepEqual((await Promise.all([1,2].map(()=>state.count('same',30000)))).map(x=>x.count).sort(),[1,2]);
    const tokens=await Promise.all(['a','b'].map(m=>state.admit(gateway,'customer_foreground',{id:'fixture',concurrency:1},m)));
    assert.equal(tokens.filter(Boolean).length,1);
    await tokens.find(Boolean).finish('success');
    await sequelize.query('SELECT pg_terminate_backend(pid) FROM mail_owner');
    await until(worker,()=>worker.exitCode!==null,true);assert.equal(worker.exitCode,1);
    await assert.rejects(commands.status('sync'));
    const next=start('worker');await until(next,()=>next.log.includes('without public HTTP'));
    await stop(web);await stop(next);
    const rollback=start('all');await until(rollback,ready);await stop(rollback);
    console.log('all -> web+worker -> all, duplicate owner refused, terminated lease fenced, AI cap=1');
});
