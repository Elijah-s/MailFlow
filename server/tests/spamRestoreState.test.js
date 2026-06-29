const test = require('node:test');
const assert = require('node:assert/strict');

const {
    isSpamAutoHidden,
    isHandledSupportState,
    buildRestoreFromSpamPatch,
    shouldApplyRestoredCategoryToTickets,
} = require('../utils/spamRestoreState');

test('isSpamAutoHidden only matches spam auto-hidden pseudo-terminal rows', () => {
    assert.equal(isSpamAutoHidden({ category: 'spam', handlingStatus: 'on_hold' }), true);
    assert.equal(isSpamAutoHidden({ category: 'account_refund', handlingStatus: 'on_hold' }), false);
    assert.equal(isSpamAutoHidden({ category: 'spam', handlingStatus: 'replied_closed' }), false);
});

test('isHandledSupportState excludes spam auto-hidden pseudo-terminal rows', () => {
    assert.equal(isHandledSupportState({ category: 'spam', handlingStatus: 'on_hold', isReplied: true }), false);
    assert.equal(isHandledSupportState({ category: 'account_refund', handlingStatus: 'on_hold', isReplied: true }), true);
    assert.equal(isHandledSupportState({ category: 'account_refund', handlingStatus: 'replied_closed', isReplied: false }), true);
});

test('buildRestoreFromSpamPatch restores spam auto-hidden rows back to pending', () => {
    const patch = buildRestoreFromSpamPatch({
        category: 'spam',
        handlingStatus: 'on_hold',
        isReplied: true,
        status: 'resolved',
    }, {
        inboxFolder: 'INBOX',
    });

    assert.deepEqual(patch, {
        folder: 'INBOX',
        category: null,
        handlingStatus: null,
        isReplied: false,
        status: 'pending',
    });
});

test('buildRestoreFromSpamPatch keeps handled support rows resolved and not eligible for my-tasks', () => {
    const patch = buildRestoreFromSpamPatch({
        category: 'account_subscription',
        handlingStatus: 'replied_closed',
        isReplied: false,
        status: 'pending',
    }, {
        inboxFolder: 'INBOX',
    });

    assert.equal(patch.folder, 'INBOX');
    assert.equal(patch.isReplied, true);
    assert.equal(patch.status, 'resolved');
    assert.equal(patch.status !== 'resolved' && patch.isReplied === false, false);
});

test('buildRestoreFromSpamPatch keeps non-spam on_hold rows handled', () => {
    const patch = buildRestoreFromSpamPatch({
        category: 'account_refund',
        handlingStatus: 'on_hold',
        isReplied: true,
        status: 'resolved',
    }, {
        inboxFolder: 'INBOX',
    });

    assert.deepEqual(patch, {
        folder: 'INBOX',
    });
});

test('buildRestoreFromSpamPatch supports unsubscribe restore category', () => {
    const patch = buildRestoreFromSpamPatch({
        category: 'spam',
        handlingStatus: 'on_hold',
        isReplied: true,
        status: 'resolved',
    }, {
        inboxFolder: 'INBOX',
        restoredCategory: 'unsubscribe',
    });

    assert.deepEqual(patch, {
        folder: 'INBOX',
        category: 'unsubscribe',
        handlingStatus: null,
        isReplied: false,
        status: 'pending',
    });
});

test('shouldApplyRestoredCategoryToTickets only updates reopened or newly created tickets', () => {
    assert.equal(
        shouldApplyRestoredCategoryToTickets(
            { category: 'spam', handlingStatus: 'on_hold' },
            { created: 0 }
        ),
        true
    );
    assert.equal(
        shouldApplyRestoredCategoryToTickets(
            { category: 'account_refund', handlingStatus: 'replied_closed' },
            { created: 1 }
        ),
        true
    );
    assert.equal(
        shouldApplyRestoredCategoryToTickets(
            { category: 'account_refund', handlingStatus: 'replied_closed' },
            { created: 0 }
        ),
        false
    );
});
