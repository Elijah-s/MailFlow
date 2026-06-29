const test = require('node:test');
const assert = require('node:assert/strict');

const {
    formatRecipientAddresses,
    extractRecipientFields,
} = require('../utils/recipientFields');

test('formatRecipientAddresses joins all parsed addresses', () => {
    const result = formatRecipientAddresses({
        value: [
            { address: 'alpha@example.com', name: 'Alpha' },
            { address: 'beta@example.com', name: 'Beta' },
        ],
        text: 'Alpha <alpha@example.com>, Beta <beta@example.com>',
    });

    assert.equal(result, 'alpha@example.com, beta@example.com');
});

test('extractRecipientFields preserves to cc and bcc for outgoing mail', () => {
    const result = extractRecipientFields({
        parsed: {
            to: { value: [{ address: 'to1@example.com' }, { address: 'to2@example.com' }] },
            cc: { value: [{ address: 'cc1@example.com' }] },
            bcc: { value: [{ address: 'bcc1@example.com' }] },
        },
        accountEmail: 'sender@example.com',
        direction: 'outgoing',
    });

    assert.deepEqual(result, {
        to: 'to1@example.com, to2@example.com',
        cc: 'cc1@example.com',
        bcc: 'bcc1@example.com',
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
    });
});

test('extractRecipientFields keeps empty to when only bcc exists', () => {
    const result = extractRecipientFields({
        parsed: {
            bcc: { value: [{ address: 'hidden@example.com' }] },
        },
        accountEmail: 'sender@example.com',
        direction: 'outgoing',
    });

    assert.deepEqual(result, {
        to: '',
        cc: null,
        bcc: 'hidden@example.com',
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
    });
});

test('extractRecipientFields marks outgoing sent copy with missing recipients as incomplete', () => {
    const result = extractRecipientFields({
        parsed: {},
        accountEmail: 'sender@example.com',
        direction: 'outgoing',
    });

    assert.deepEqual(result, {
        to: 'sender@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: true,
        recipientInfoReason: 'sent_copy_missing_recipients',
    });
});

test('extractRecipientFields does not mark incoming mail as incomplete', () => {
    const result = extractRecipientFields({
        parsed: {},
        accountEmail: 'receiver@example.com',
        direction: 'incoming',
    });

    assert.deepEqual(result, {
        to: 'receiver@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
    });
});
