'use strict';
const {createHash}=require('node:crypto');
const digest=s=>createHash('sha256').update(s).digest('hex');
const canonical=mail=>JSON.stringify([mail.body,mail.htmlBody,mail.getDataValue ? mail.getDataValue('attachments') : mail.attachments]);
async function append(db,transaction,{kind,batch,email,source,content}) {
    const values=[kind,batch,email,digest(source),Buffer.byteLength(source),JSON.stringify(content),digest(JSON.stringify(content))];
    const [inserted]=await db.query(`INSERT INTO mail_history(kind,batch,email,digest,bytes,content,checksum)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING email`,{bind:values,transaction});
    if (inserted.length) return true;
    const [same]=await db.query(`SELECT email FROM mail_history WHERE kind=$1 AND batch=$2 AND email=$3
        AND digest=$4 AND bytes=$5 AND content=$6 AND checksum=$7`,{bind:values,transaction});
    if (!same.length) throw new Error('HISTORY_PROTECTED');
    return false;
}
async function activate(db,kind,batch,active,transaction) {
    await db.query('INSERT INTO mail_history_events(kind,batch,active) VALUES($1,$2,$3)',{bind:[kind,batch,active],transaction});
}
async function select(mail,kind,db=require('../models').sequelize) {
    const source=kind==='inline'?mail.htmlBody:canonical(mail);
    if (!source) return;
    const [rows]=await db.query(`SELECT h.content,h.checksum FROM mail_history h
        JOIN LATERAL (SELECT active,seq FROM mail_history_events e WHERE e.kind=h.kind AND e.batch=h.batch ORDER BY seq DESC LIMIT 1) event ON event.active
        WHERE h.email=$1 AND h.kind=$2 AND h.digest=$3 AND h.bytes=$4 ORDER BY event.seq DESC LIMIT 1`,
    {bind:[mail.id,kind,digest(source),Buffer.byteLength(source)]});
    const row=rows[0];
    if (!row || digest(JSON.stringify(row.content))!==row.checksum) return;
    if (kind==='archive' && JSON.stringify(row.content)!==source) return;
    if (kind==='inline') {
        const ids=[...require('./mailInlineImageHtml').extractReferencedMailInlineRefIds(row.content)];
        if (!ids.length) return;
        const [refs]=await db.query('SELECT "refId",sha256,ext,"sizeBytes" FROM "EmailInlineImageRefs" WHERE "emailId"=$1 AND "refId"=ANY($2::uuid[])',{bind:[mail.id,ids]});
        if (refs.length!==ids.length) return;
        for(const ref of refs) await require('./mailInlineImageStore').statVerifiedObject({sha256:ref.sha256,ext:ref.ext,expectedSizeBytes:ref.sizeBytes,verifyHash:true});
    }
    return row.content;
}
async function display(mail) {
    if (!mail) return mail;
    try {
        if (process.env.MAIL_HISTORY_READ_ENABLED==='true') {
            const archived=await select(mail,'archive');
            if (archived) [mail.body,mail.htmlBody]=archived;
        }
        if (process.env.MAIL_INLINE_HISTORY_READ_ENABLED==='true') {
            const html=await select(mail,'inline');
            if (html) mail.htmlBody=html;
        }
    } catch (error) { console.warn('[History] online fallback',error.code||error.name); }
    return mail;
}
module.exports={append,activate,select,display,canonical,digest};
