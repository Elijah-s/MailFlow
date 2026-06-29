const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const apiRoutes = require('../routes/api');

function stubMethod(object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    return () => {
        object[key] = original;
    };
}

test('email draft summary separates AutoReply v3 drafts from legacy pending drafts', async () => {
    const calls = [];
    const restore = [
        stubMethod(models.DraftReply, 'findOne', async options => {
            calls.push(options.where);
            if (options.where.triggerType === 'auto_reply_v3') return null;
            return { id: 77, status: 'pending', triggerType: 'manual' };
        }),
        stubMethod(models.AutoReplyApprovalTask, 'findOne', async () => null),
    ];

    try {
        const [v3Draft, v3Approval, legacyDraft] = await Promise.all([
            apiRoutes._internal.getLatestAutoReplyV3DraftSummary(123),
            apiRoutes._internal.getLatestAutoReplyV3ApprovalSummary(123),
            apiRoutes._internal.getLatestLegacyDraftSummary(123),
        ]);

        assert.equal(v3Draft, null);
        assert.equal(v3Approval, null);
        assert.equal(legacyDraft.id, 77);
        assert.equal(calls[0].triggerType, 'auto_reply_v3');
        assert.deepEqual(calls[1].triggerType, { [require('sequelize').Op.ne]: 'auto_reply_v3' });
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('email draft summary only treats pending AutoReply v3 drafts as active draft blockers', async () => {
    const restore = [
        stubMethod(models.DraftReply, 'findOne', async options => {
            assert.equal(options.where.status, 'pending');
            assert.equal(options.where.triggerType, 'auto_reply_v3');
            return null;
        }),
    ];

    try {
        const result = await apiRoutes._internal.getLatestAutoReplyV3DraftSummary(456);
        assert.equal(result, null);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});
