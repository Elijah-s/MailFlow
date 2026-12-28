const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { observeRequest, observeDatabase } = require('../services/runtimeMetrics');
test('request timing associates queries without leaking email data or query text', async t => {
    const recorded = [];
    t.mock.method(console,'info',value => recorded.push(JSON.parse(value)));
    const hooks = {};
    observeDatabase({addHook:(name,fn)=>{hooks[name]=fn;}},'sequelize');
    const req = { method:'GET', headers:{}, url:'/emails/12?private=sample',body:'sample',route:{path:'/emails/:id'} };
    const res = new EventEmitter(); res.statusCode=500;
    observeRequest(req,res,() => {
        const query = {sql:'sample'};
        hooks.beforeQuery({},query); hooks.afterQuery({},query);
        res.emit('finish');
    });
    assert.equal(recorded[0].dbCount,1);
    assert.equal(recorded[0].route,'/emails/:id');
    assert.ok(!JSON.stringify(recorded).includes('sample'));
});

test('mounted routes keep the static prefix and omit parameter values and query strings', t => {
    const records = [];
    t.mock.method(console, 'info', line => records.push(JSON.parse(line)));
    for (const baseUrl of ['/api/emails', '/api/users']) {
        const req = { method: 'GET', headers: {}, baseUrl, route: { path: '/:id' }, params: { id: 'private-id' },
            url: '/private-id?q=private-query', originalUrl: baseUrl + '/private-id?q=private-query' };
        const res = new EventEmitter();
        res.statusCode = 500;
        observeRequest(req, res, () => res.emit('finish'));
    }
    assert.deepEqual(records.map(record => record.route), ['/api/emails/:id', '/api/users/:id']);
    assert.doesNotMatch(JSON.stringify(records), /private-id|private-query/);
});

test('invalid query and pool hook arguments are ignored without disturbing valid timings', t => {
    const records = [];
    t.mock.method(console, 'info', line => records.push(JSON.parse(line)));
    const hooks = {};
    observeDatabase({ addHook(name, fn) { hooks[name] = fn; } }, 'sequelize');
    const res = new EventEmitter();
    res.statusCode = 500;
    observeRequest({ method: 'GET', headers: {}, baseUrl: '/api' }, res, () => {
        for (const hook of Object.values(hooks)) {
            for (const value of [undefined, null, false, 0, 42, 'invalid']) {
                hook(value);
                hook(null, value);
            }
        }
        const query = {};
        hooks.beforeQuery({}, query);
        hooks.afterQuery({}, query);
        res.emit('finish');
    });
    assert.equal(records[0].dbCount, 1);
    assert.equal(records[0].route, 'unmatched');
});
