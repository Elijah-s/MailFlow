'use strict';
const {createHash,randomUUID}=require('node:crypto');
const split=()=>['web','worker'].includes(process.env.PROCESS_ROLE);
const hash=k=>createHash('sha256').update(String(k)).digest('hex');
const db=()=>require('../models').sequelize;
async function query(sql,bind=[],transaction) {return (await db().query(sql,{bind,transaction}))[0];}
function locked(name,fn) {
    if (!split()) return fn();
    return db().transaction(async t=>{
        await require('./dbLocks').acquireTransactionAdvisoryLock(db(),'shared:'+name,t);
        return fn(t);
    });
}
async function put(key,value,ttl,t) {
    await query(`INSERT INTO mail_ephemeral VALUES($1,$2,now()+$3::int * interval '1 ms') ON CONFLICT(key)
        DO UPDATE SET value=excluded.value,expires=excluded.expires`,[key,JSON.stringify(value),ttl],t);
}
async function get(key,t) {
    return (await query('SELECT value FROM mail_ephemeral WHERE key=$1 AND expires>now()',[key],t))[0]?.value;
}
async function take(key) {
    return (await query('DELETE FROM mail_ephemeral WHERE key=$1 AND expires>now() RETURNING value',[key]))[0]?.value;
}
async function count(name,ms) {
    const k='limit:'+hash(name);
    return locked(k,async t=>{
        const now=Date.now();
        const entry=await get(k,t)||{count:0,resetTime:now+ms};
        entry.count++;
        await put(k,entry,Math.max(1,entry.resetTime-now),t);
        return entry;
    });
}
async function admit(gateway,lane,provider,model) {
    const id=hash(provider.id||provider.name);
    const health='health:'+id+':'+hash(model);
    const key='ai:'+randomUUID();
    return locked('ai',async t=>{
        const h=await get(health,t);
        if (h?.until>Date.now()) return null;
        const active=await query("SELECT value FROM mail_ephemeral WHERE key LIKE 'ai:%' AND expires>now()",[],t);
        const counters=new gateway.constructor();
        for (const {value} of active) {
            const k=value.id+'::';
            const counts=counters.getCounts(k);
            counts.total++; counts[value.lane]++;
            counters.activeByProvider.set(k,counts);
        }
        if (!counters.canAcquire({provider:{id,concurrency:gateway.getProviderCapacity(provider)},model:'',lane}).allowed) return null;
        await put(key,{id,lane},900000,t);
        const renew=setInterval(()=>query("UPDATE mail_ephemeral SET expires=now()+interval '15 minutes' WHERE key=$1",[key]).catch(()=>{}),30000);
        renew.unref();
        return {async finish(outcome){
            clearInterval(renew);
            await locked('ai',async tx=>{
                await query('DELETE FROM mail_ephemeral WHERE key=$1',[key],tx);
                if (outcome==='success') await query('DELETE FROM mail_ephemeral WHERE key=$1',[health],tx);
                if (outcome==='failure') {
                    const {cooldownMs,cooldownFailureThreshold}=gateway.getLaneConfig();
                    const failures=((await get(health,tx))?.failures||0)+1;
                    await put(health,failures>=cooldownFailureThreshold?{until:Date.now()+cooldownMs}:{failures},cooldownMs,tx);
                }
            });
        }};
    });
}
module.exports={split,hash,locked,get,put,take,count,admit};
