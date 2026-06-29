const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const {
    buildIncomingDirectionWhere,
    shouldRestrictSearchToIncoming,
} = require('../utils/emailSearchScope');

test('workflow search without explicit folder is restricted to incoming emails', () => {
    assert.equal(
        shouldRestrictSearchToIncoming({ folder: '', hasWorkflowFilters: true }),
        true
    );
});

test('normal global search without workflow filters keeps outgoing searchable', () => {
    assert.equal(
        shouldRestrictSearchToIncoming({ folder: '', hasWorkflowFilters: false }),
        false
    );
});

test('non-sent folder search is restricted to incoming emails', () => {
    assert.equal(
        shouldRestrictSearchToIncoming({ folder: 'INBOX', hasWorkflowFilters: false }),
        true
    );
});

test('sent-folder search does not restrict to incoming emails', () => {
    assert.equal(
        shouldRestrictSearchToIncoming({ folder: '已发送', hasWorkflowFilters: true }),
        false
    );
});

test('incoming direction filter matches null/incoming only', () => {
    assert.deepEqual(buildIncomingDirectionWhere(Op), {
        [Op.or]: [null, 'incoming'],
    });
});
