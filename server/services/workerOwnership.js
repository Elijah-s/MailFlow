'use strict';
const fs = require('node:fs');
const {randomUUID} = require('node:crypto');
const {tryAcquireAdvisoryLock, advisoryLockKeyParts} = require('./dbLocks');
const key = 'mailflow:background-owner:v1';
const [a,b] = advisoryLockKeyParts(key).map(n => n >>> 0);
const held = `EXISTS (SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'
    AND granted AND classid=` + a + ' AND objid=' + b + ' AND objsubid=2';
const path = () => process.env.MAIL_TEST_ROOT ? process.env.MAIL_TEST_ROOT+'/owner-'+process.pid : '/tmp/mail-worker-'+process.pid;
async function purgeExpiredEphemeralKeys(db) {
    await db.query(`DELETE FROM mail_ephemeral WHERE key IN (
        SELECT key FROM mail_ephemeral WHERE expires < now() ORDER BY expires ASC LIMIT 500 FOR UPDATE SKIP LOCKED
    )`);
}
async function claim(pool, db, onLost) {
    const lock = await tryAcquireAdvisoryLock(pool,key,{onLost,heartbeatIntervalMs:10000,heartbeatTimeoutMs:5000});
    if (!lock.acquired) throw new Error('WORKER_ALREADY_RUNNING');
    const epoch = randomUUID();
    await lock.onSession(`INSERT INTO mail_owner(epoch,pid,heartbeat) VALUES ($1,pg_backend_pid(),now())
        ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch,pid=excluded.pid,heartbeat=now(),snapshot=null`,[epoch]);
    let timer, pending, stopped = false;
    async function beat(snapshot) {
        const deadline = setTimeout(() => onLost(new Error('Worker health timeout')),15000);
        try {
            const status = await snapshot();
            await db.authenticate();
            await purgeExpiredEphemeralKeys(db);
            const rows = await lock.onSession(`UPDATE mail_owner SET heartbeat=clock_timestamp(),snapshot=$2
                WHERE epoch=$1 AND pid=pg_backend_pid() AND `+held+') RETURNING pid',[epoch,JSON.stringify(status)]);
            if (rows.length !== 1) throw new Error('WORKER_FENCED');
            if (stopped) return;
            if (process.env.PROCESS_ROLE === 'worker') {
                const tmp = path()+'.'+randomUUID();
                fs.writeFileSync(tmp,JSON.stringify({pid:process.pid,epoch,at:Date.now(),boot:process.env.MAIL_WORKER_BOOT}),{flag:'wx',mode:0o600});
                fs.renameSync(tmp,path());
            }
        } finally { clearTimeout(deadline); }
    }
    const sync=require('./imapSync');
    sync.checkOwner=async()=>{
        const rows=await lock.onSession('SELECT 1 FROM mail_owner WHERE epoch=$1 AND '+held+')',[epoch]);
        if (rows.length!==1) throw Error('WORKER_FENCED');
    };
    return {epoch, async start(snapshot) {
        await beat(snapshot);
        timer = setInterval(() => {
            if (!pending) pending = beat(snapshot).catch(onLost).finally(() => { pending=null; });
        },5000);
    }, async stop() {
        stopped=true;
        clearInterval(timer);
        await pending;
        await lock.onSession('UPDATE mail_owner SET snapshot=null WHERE epoch=$1',[epoch]);
    }};
}
module.exports = {claim, purgeExpiredEphemeralKeys};
