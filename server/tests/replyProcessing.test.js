const test = require('node:test');
const assert = require('node:assert/strict');

const {
    TERMINAL_REPLY_PROCESS_STATUSES,
    isTerminalReplyProcessStatus,
    deriveIsRepliedFromHandlingStatus,
    isHandledByReplyProcess,
} = require('../utils/replyProcessing');

test('terminal reply/process statuses stay aligned with expected business set', () => {
    assert.deepEqual(TERMINAL_REPLY_PROCESS_STATUSES, ['replied_closed', 'replied_followup', 'on_hold']);
});

test('deriveIsRepliedFromHandlingStatus returns true for terminal states', () => {
    assert.equal(deriveIsRepliedFromHandlingStatus('replied_closed'), true);
    assert.equal(deriveIsRepliedFromHandlingStatus('replied_followup'), true);
    assert.equal(deriveIsRepliedFromHandlingStatus('on_hold'), true);
});

test('deriveIsRepliedFromHandlingStatus returns false for pending/null states', () => {
    assert.equal(deriveIsRepliedFromHandlingStatus('pending_verification'), false);
    assert.equal(deriveIsRepliedFromHandlingStatus(null), false);
    assert.equal(deriveIsRepliedFromHandlingStatus(''), false);
});

test('isTerminalReplyProcessStatus only treats terminal states as handled', () => {
    assert.equal(isTerminalReplyProcessStatus('replied_closed'), true);
    assert.equal(isTerminalReplyProcessStatus('pending_verification'), false);
});

test('isHandledByReplyProcess treats terminal handling status as handled even if isReplied is false', () => {
    assert.equal(isHandledByReplyProcess({ isReplied: false, handlingStatus: 'replied_closed' }), true);
});

test('isHandledByReplyProcess keeps pending verification in unhandled bucket', () => {
    assert.equal(isHandledByReplyProcess({ isReplied: false, handlingStatus: 'pending_verification' }), false);
});
