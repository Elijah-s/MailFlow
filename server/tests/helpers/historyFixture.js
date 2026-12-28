const fixture=process.env.MAIL_TEST_ROOT && process.env.DB_NAME==='mail_batch4_fixture' && process.env.DB_HOST==='127.0.0.1' && process.env.NODE_ENV==='test';
async function initialize(t) {
    if (!fixture) throw Error('Missing isolated database');
    const models=require('../../models');
    const {sequelize,MailAccount,Email,User}=models;
    t.after(async()=>{await sequelize.close();await models.sourceMutationSequelize.close();});
    const [[{n}]]=await sequelize.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'");
    if(n!==0) throw Error('Expected empty PostgreSQL');
    for(const model of [MailAccount,Email,User]) {
        const columns=Object.entries(model.rawAttributes).filter(([,attr])=>attr.type.key!=='VIRTUAL');
        const sql=columns.map(([name,attr])=>'"'+(attr.field||name)+'" '+(attr.type.key==='ENUM'?'TEXT':attr.type.toSql())+(name==='id'?' PRIMARY KEY':''));
        await sequelize.query('CREATE TABLE "'+model.tableName+'" ('+sql.join(',')+')');
    }
    await sequelize.query(`CREATE TABLE "SenderNotes" ("accountId" int,"normalizedSenderEmail" text,note text);
        INSERT INTO "MailAccounts"(id,email,"isActive") VALUES(7,'seven@example.invalid',true),(8,'eight@example.invalid',true),(9,'removed@example.invalid',false);
        UPDATE "MailAccounts" SET "removedAt"=now() WHERE id=9`);
    for(const name of ['20261218100000-create-email-inline-image-refs','20261218140200-create-history-projections']) {
        const migration=require('../../migrations/'+name);
        for(let i=0;i<2;i++)await sequelize.transaction(transaction=>migration.up({sequelize,transaction}));
    }
    return models;
}
module.exports={fixture,initialize};
