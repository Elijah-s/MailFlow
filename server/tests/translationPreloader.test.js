const test = require('node:test');
const assert = require('node:assert/strict');

const {
    isTranslationPreloadDirection,
    isTranslationPreloadFolder,
} = require('../services/translationPreloader');

test('预翻译方向包含来信与已发', () => {
    assert.equal(isTranslationPreloadDirection('incoming'), true);
    assert.equal(isTranslationPreloadDirection('outgoing'), true);
    assert.equal(isTranslationPreloadDirection('draft'), false);
    assert.equal(isTranslationPreloadDirection(null), false);
});

test('预翻译范围包含收件箱', () => {
    assert.equal(isTranslationPreloadFolder('INBOX'), true);
    assert.equal(isTranslationPreloadFolder('收件箱'), true);
});

test('预翻译范围排除垃圾邮件与已删除文件夹', () => {
    assert.equal(isTranslationPreloadFolder('垃圾邮件'), false);
    assert.equal(isTranslationPreloadFolder('Junk'), false);
    assert.equal(isTranslationPreloadFolder('Spam'), false);
    assert.equal(isTranslationPreloadFolder('Trash'), false);
    assert.equal(isTranslationPreloadFolder('已删除'), false);
});

test('预翻译范围包含已发文件夹', () => {
    assert.equal(isTranslationPreloadFolder('Sent'), true);
    assert.equal(isTranslationPreloadFolder('Sent Mail'), true);
    assert.equal(isTranslationPreloadFolder('已发送'), true);
    assert.equal(isTranslationPreloadFolder('发件箱'), true);
});

test('预翻译范围不包含普通归档文件夹', () => {
    assert.equal(isTranslationPreloadFolder('已归档'), false);
    assert.equal(isTranslationPreloadFolder('Archive'), false);
});

test('300 candidates re-read only the 10 unfinished bodies and revalidate changes and language', async t=>{
    const { Email, TranslationCache, TranslationJob } = require('../models');
    const { Op } = require('sequelize');
    const service = require('../services/translationService');
    const {hashTranslationText} = require('../utils/translationReuse');
    const {getEmailsToTranslate} = require('../services/translationPreloader')._internal;
    const rows = Array.from({length:300},(_,i)=>({id:i+1,updatedAt:new Date(10000),receivedAt:new Date(10000),body:'Test question',subject:'',direction:'incoming',folder:'INBOX'}));
    let fetched=0,lang='zh-CN';
    t.mock.method(service,'getTargetLanguage',()=>lang);
    t.mock.method(Email,'findAll',async opts=>{
        if (!opts.attributes.includes('body')) return rows.map(({id,updatedAt,receivedAt})=>({id,updatedAt,receivedAt}));
        const ids=opts.where.id[Op.in]; fetched+=ids.length;
        return rows.filter(row=>ids.includes(row.id));
    });
    t.mock.method(TranslationCache,'findAll',async()=>[]);
    t.mock.method(TranslationJob,'findAll',async()=>rows.slice(0,290).map(row=>({id:row.id,emailId:row.id,type:'body',status:'succeeded',isStructured:true,
        targetLanguage:'zh-CN',sourceHash:hashTranslationText('Test question'),translation:JSON.stringify([{original:'Test question',translated:'问题'}])})));
    assert.equal((await getEmailsToTranslate(99)).length,10); assert.equal(fetched,300);
    fetched=0; assert.equal((await getEmailsToTranslate(99)).length,10); assert.equal(fetched,10);
    rows[0].updatedAt=new Date(20000);rows[0].body='New question';fetched=0;
    assert.equal((await getEmailsToTranslate(99)).length,11);assert.equal(fetched,11);
    lang='en';fetched=0;await getEmailsToTranslate(99);assert.equal(fetched,300);
    assert.equal((await getEmailsToTranslate(99,{remaining:0,candidates:300})).length,0);
});
