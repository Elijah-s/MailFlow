'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const lifecycle = require('../services/mailAccountLifecycleService');
const replyService = require('../services/replyService');
const outcomes = require('../services/replySuggestions/outcome');
const originalEmail = { id: 1, accountId: 3, MailAccount: { id: 3 } };
const sends = [], records = [];
let validationError = null, sendError = null, recordError = null;
lifecycle.findOperationalEmailByPk = async () => originalEmail;
replyService.sendReplyAndPersist = async args => { sends.push(args); if (sendError) throw sendError; return { sendResult: { messageId: 'm' }, sentEmail: { id: 99 } }; };
outcomes.createOutcomeService = () => ({ validateForReply: async args => { if (validationError) throw validationError; return args.id ? { id: args.id } : null; },
    recordReply: async args => { records.push(args); if (recordError) throw recordError; } });
const router = require('../routes/api');
const { findRoute } = require('./helpers/routeStack');
const handler = findRoute(router, 'post', '/emails/:id/reply').route.stack.at(-1).handle;
async function run(body) {
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await handler({ body, params: { id: '1' }, user: { id: 5 }, headers: { 'idempotency-key': 'original-key' } }, response); return response;
}
test('invalid suggestion stops send; success records only after send and preserves outbound arguments', async () => {
    validationError = Object.assign(new Error('建议不属于这封邮件'), { statusCode: 400 });
    assert.equal((await run({ content: 'Hello', replySuggestionId: '2' })).statusCode, 400); assert.equal(sends.length, 0);
    validationError = null;
    const response = await run({ content: '<p>Hello</p>', isHtml: true, bcc: ['audit@test.invalid'], attachments: [], subject: 'Re: Help', replySuggestionId: '2' });
    assert.equal(response.body.success, true); assert.equal(sends.length, 1); assert.equal(sends[0].idempotencyKey, 'original-key');
    assert.equal(sends[0].content, '<p>Hello</p>'); assert.equal(sends[0].isHtml, true); assert.deepEqual(sends[0].bcc, ['audit@test.invalid']);
    assert.equal(sends[0].subject, 'Re: Help'); assert.equal(sends[0].source, 'reply_api'); assert.equal(records[0].suggestion.id, '2');
});
test('failed send never records outcome; ancillary outcome failure never changes successful send response', async () => {
    const before = records.length; sendError = new Error('send failed');
    assert.equal((await run({ content: 'Hello', replySuggestionId: '2' })).statusCode, 500); assert.equal(records.length, before);
    sendError = null; recordError = new Error('database error');
    assert.equal((await run({ content: 'Hello', replySuggestionId: '2' })).body.success, true); recordError = null;
});
