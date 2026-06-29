const test = require('node:test');
const assert = require('node:assert/strict');

const {
    shouldBackfillOutgoingRecipients,
} = require('../utils/outgoingRecipients');

test('backfill selects outgoing emails with missing cc/bcc', () => {
    assert.equal(shouldBackfillOutgoingRecipients({
        direction: 'outgoing',
        imapUid: 10,
        to: 'user@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: false,
    }, 'sender@example.com'), true);
});

test('backfill selects incomplete sent copies even when recipient fields exist', () => {
    assert.equal(shouldBackfillOutgoingRecipients({
        direction: 'outgoing',
        imapUid: 11,
        to: 'sender@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: true,
    }, 'sender@example.com'), true);
});

test('backfill skips incoming or non-imap emails', () => {
    assert.equal(shouldBackfillOutgoingRecipients({
        direction: 'incoming',
        imapUid: 12,
        to: 'user@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: false,
    }, 'sender@example.com'), false);

    assert.equal(shouldBackfillOutgoingRecipients({
        direction: 'outgoing',
        imapUid: null,
        to: 'user@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: false,
    }, 'sender@example.com'), false);
});
