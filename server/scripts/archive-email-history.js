'use strict';
const {append,activate,canonical,digest}=require('../services/historyProjection');
async function archive(db,{batch,after=0,through,limit=20,mode='inventory',maxBytes=32*1024*1024}) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,80}$/.test(batch||'') || !['inventory','copy','audit','deactivate'].includes(mode)) throw Error('Invalid history request');
    if (mode==='deactivate') return activate(db,'archive',batch,false);
    if (![after,through,limit,maxBytes].every(Number.isSafeInteger) || through<=after || after<0 || limit<1 || limit>500 || maxBytes<1 || maxBytes>33554432) throw Error('Invalid range');
    if (mode==='copy' && process.env.MAIL_HISTORY_COPY_ENABLED!=='true') throw Error('HISTORY_PROTECTED');
    return db.transaction(async transaction=>{
        const query=async(sql,bind)=>(await db.query(sql,{transaction,bind}))[0];
        await db.query("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='30s'",{transaction});
        await require('../services/dbLocks').acquireTransactionAdvisoryLock(db,'history:'+batch,transaction);
        const meta=await query(`SELECT id,octet_length(json_build_array(body,"htmlBody",attachments)::text) AS bytes FROM "Emails" WHERE id>$1 AND id<=$2 ORDER BY id LIMIT $3`,[after,through,limit]);
        let bytes=0, count=0, nextAfterId=after;
        for(const row of meta) {
            if (row.bytes>maxBytes && !count) throw Error('HISTORY_ITEM_TOO_LARGE '+row.id);
            if (row.bytes+bytes>maxBytes) break;
            if (mode!=='inventory') {
                const [mail]=await query(`SELECT id,body,"htmlBody",attachments FROM "Emails" WHERE id=$1 AND octet_length(json_build_array(body,"htmlBody",attachments)::text)=$2 FOR SHARE`,[row.id,row.bytes]);
                if (!mail) throw Error('HISTORY_SOURCE_CHANGED');
                const source=canonical(mail);
                if (mode==='copy') await append(db,transaction,{batch,email:mail.id,kind:'archive',source,content:JSON.parse(source)});
                const [match]=await query(`SELECT email FROM mail_history WHERE kind='archive' AND batch=$1 AND email=$2 AND digest=$3 AND checksum=$3 AND content=$4`,[batch,mail.id,digest(source),source]);
                if (!match) throw Error('HISTORY_VERIFY_FAILED');
            }
            bytes+=row.bytes;nextAfterId=row.id;count++;
        }
        if (mode==='copy' && count) await activate(db,'archive',batch,true,transaction);
        return {mode,count,bytes,nextAfterId};
    });
}
if (require.main===module) {
    const {sequelize}=require('../models');
    const [mode,batch,after,through,limit]=process.argv.slice(2);
    archive(sequelize,{mode,batch,after:Number(after),through:Number(through),limit:Number(limit||20)})
        .then(result=>console.log(JSON.stringify(result))).catch(e=>{console.error(e.code||e.message);process.exitCode=1;}).finally(()=>sequelize.close());
}
module.exports={archive};
