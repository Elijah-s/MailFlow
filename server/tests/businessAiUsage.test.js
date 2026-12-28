const test = require('node:test');
const assert = require('node:assert/strict');
const { startUsage, usageValues, logTokenUsage } = require('../services/tokenUsageService');
const { TokenUsageLog } = require('../models');
test('each provider request records once, preserving model identity, fallback and usage source', () => {
    const rows = [];
    for (const providerId of ['first','second']) {
        const finish = startUsage({ providerId, model:'model', feature:'reply_suggestion', stage:'draft',
            usedFallback:providerId === 'second', queueWaitMs:15 }, entry => rows.push(usageValues(entry)));
        finish(providerId === 'first' ? {prompt_tokens:3,completion_tokens:2,total_tokens:7} : null,'abcd','示例');
        finish();
    }
    assert.deepEqual(rows.map(x => [x.providerId,x.usedFallback,x.usageSource,x.totalTokens]),
        [['first',false,'actual',7],['second',true,'estimated',2]]);
    assert.equal(usageValues({}).usageSource,'unknown');
    assert.equal(JSON.stringify(rows).includes('示例'),false);
});
test('test and simulated requests never persist business usage', async t => {
    const write = t.mock.method(TokenUsageLog,'create',async () => {});
    for (const flags of [{},{cached:true},{simulated:true},{sent:false}]) await logTokenUsage({feature:'chat',totalTokens:3,...flags});
    assert.equal(write.mock.callCount(),0);
});
