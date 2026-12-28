'use strict';
const {randomUUID,createHash} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const web = () => process.env.PROCESS_ROLE === 'web';
async function rows(sql,bind=[],transaction) {
    return (await require('../models').sequelize.query(sql,{bind,transaction}))[0];
}
const live = `snapshot IS NOT NULL AND heartbeat > clock_timestamp()-interval '25 seconds'
    AND EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.pid=mail_owner.pid)`;
const unavailable = () => Object.assign(new Error('Background unavailable'),{status:503});
async function status(name) {
    const [row] = await rows('SELECT snapshot FROM mail_owner WHERE '+live);
    if (!row) throw unavailable();
    return row.snapshot[name];
}
async function submit(kind,params,actor=null,requestKey=null,transaction) {
    const digest = createHash('sha256').update(JSON.stringify([actor,kind,params,requestKey])).digest('hex');
    const id = requestKey ? digest.slice(0,32) : randomUUID();
    const [job] = await rows(`INSERT INTO mail_commands(id,kind,params,actor)
        SELECT $1,$2,$3,$4 FROM mail_owner WHERE `+live+` ON CONFLICT(id) DO UPDATE SET id=excluded.id RETURNING id`,
    [id,kind,JSON.stringify(params),actor],transaction);
    if (!job) throw unavailable();
    return job.id;
}
async function wait(id,onProgress,timeout=240000) {
    const start=Date.now();
    let last;
    while (Date.now()-start < timeout) {
        const [row] = await rows('SELECT state,result FROM mail_commands WHERE id=$1',[id]);
        if (!row || ['failed','uncertain'].includes(row.state)) throw unavailable();
        if (row.state==='done') return row.result;
        if (onProgress && row.result && last!==row.result.current) { last=row.result.current; onProgress(row.result); }
        await delay(250);
    }
    throw Object.assign(new Error('Background timeout'),{status:504,jobId:id});
}
async function execute({kind,params:p,actor},progress) {
    const sync=require('./imapSync');
    const idle=require('./imapIdleService');
    const {MailAccount,Email}=require('../models');
    const {assertMailAccountOperational}=require('./mailAccountLifecycleService');
    if (['sync','spam','gap','publish','flag','move','readAll'].includes(kind)) {
        const auth=require('../authorization/authorizationService');
        const {PERMISSIONS}=require('../middleware/permissions');
        const identity=await auth.getAuthorizationSnapshot(actor);
        const permitted=kind==='sync'?PERMISSIONS.MAIL_SYNC_MANAGE:kind==='spam'?PERMISSIONS.AI_CONFIG_MANAGE:PERMISSIONS.EMAIL_WRITE;
        if (['gap','publish'].includes(kind) ? (!identity?.isRoot || !auth.hasPermission(identity,'knowledge:config:manage')) : !auth.hasPermission(identity,permitted)) throw unavailable();
    }
    if (kind==='sync') {
        const options={folders:p.folders,fullSync:!!p.fullSync,source:'manual'};
        if (!p.accountId) return sync.syncAllAccounts(options);
        const account=await MailAccount.findByPk(p.accountId);
        assertMailAccountOperational(account);
        if (p.version && +account.updatedAt!==p.version) throw unavailable();
        return sync.syncAccount(account,options);
    }
    if (kind==='account') {
        const account=await MailAccount.findByPk(p.accountId);
        idle.removeAccount(p.accountId);
        sync.removeAccount(p.accountId);
        if (account?.isActive && !account.removedAt) await idle.syncAccount(account);
        return;
    }
    if (kind==='spam') return require('./spamFilter').processAllAccountsWithProgress(progress);
    if (kind==='gap') return require('./knowledgeGap').getKnowledgeGapService().start();
    if (kind==='publish') return require('./knowledgeAdmin').getKnowledgeAdminServices().publisher.start(p.id,actor,{background:false});
    if (kind==='body') { sync.queueBodyFetch(p.id,{accountId:p.accountId,reason:'api_get_email',source:'api'}); return; }
    if (kind==='readAll') return sync.markAllAsReadOnServer(p.accountId,p.folder);
    const email=await Email.findByPk(p.id);
    if (!email || email.accountId!==p.accountId) throw unavailable();
    if (kind==='preload') { await require('./translationPreloader').processSingleEmail(email); return; }
    if (kind==='flag') {
        const source={...email.dataValues,folder:p.folder||email.folder};
        return (p.read??email.isRead) ? sync.markAsReadOnServer(source) : sync.markAsUnreadOnServer(source);
    }
    if (kind==='move') return sync.moveEmailOnServer({...email.dataValues,folder:p.from},p.to);
    throw unavailable();
}
async function start(epoch) {
    await rows(`UPDATE mail_commands SET state=CASE WHEN kind IN ('sync','account','body','flag','preload')
        THEN 'queued' ELSE 'uncertain' END WHERE state='running' AND epoch<>$1`,[epoch]);
    let running,stopped=false;
    const disabled = process.env.PROCESS_ROLE==='all';
    let lastPoll=0;
    async function tick() {
        // All-mode only consumes commands left over from a role switch.
        if (disabled && Date.now()-lastPoll<5000) return;
        lastPoll=Date.now();
        const [job]=await rows(`UPDATE mail_commands SET epoch=$1,state='running' WHERE id=(SELECT id FROM mail_commands
            WHERE state='queued' AND EXISTS (SELECT 1 FROM mail_owner WHERE epoch=$1) ORDER BY created,sequence LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,[epoch]);
        if (!job) return;
        const update=(state,value)=>rows(`UPDATE mail_commands SET state=$3,result=$4 WHERE id=$1 AND epoch=$2 AND state='running'
            AND EXISTS(SELECT 1 FROM mail_owner WHERE epoch=$2)`,[job.id,epoch,state,JSON.stringify(value??null)]);
        try {
            const result=await execute(job,p=>update('running',{current:p.current,total:p.total}).catch(()=>{}));
            await update('done',result);
        } catch (err) {
            console.error('[Background]',job.kind,err.code||err.name);
            await update('failed',null);
        }
    }
    const timer=setInterval(()=>{
        if (!running && !stopped) running=tick().catch(e=>console.error('[Queue]',e.code||e.name)).finally(()=>{running=null;});
    },250);
    return {stop(){stopped=true;clearInterval(timer);},drain:()=>running};
}
module.exports={web,submit,status,wait,start};
