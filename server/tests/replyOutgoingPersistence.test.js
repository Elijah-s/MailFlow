const test = require('node:test');
const assert = require('node:assert/strict');

const {
    buildManualOutgoingRecipientFields,
} = require('../utils/outgoingRecipients');
const {
    buildOriginalEmailReplyUpdates,
} = require('../services/replyService');

test('manual outgoing fields preserve bcc and default metadata', () => {
    assert.deepEqual(buildManualOutgoingRecipientFields({
        to: 'target@example.com',
        bcc: 'hidden@example.com',
    }), {
        to: 'target@example.com',
        cc: null,
        bcc: 'hidden@example.com',
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
    });
});

test('manual outgoing fields do not mark forward/reply records as incomplete', () => {
    const result = buildManualOutgoingRecipientFields({
        to: 'target@example.com',
    });

    assert.equal(result.recipientInfoIncomplete, false);
    assert.equal(result.recipientInfoReason, null);
});

test('reply persistence does not implicitly close handling workflow', () => {
    assert.deepEqual(buildOriginalEmailReplyUpdates(), {
        status: 'resolved',
        isReplied: true,
    });
    assert.equal(Object.hasOwn(buildOriginalEmailReplyUpdates(), 'handlingStatus'), false);
});
