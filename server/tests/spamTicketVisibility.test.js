const test = require('node:test');
const assert = require('node:assert/strict');

const { EmailTicket } = require('../models');
const {
    appendTicketNote,
    hideTicketsForSpam,
    restoreTicketsFromSpam,
} = require('../utils/spamTicketVisibility');

function makeTicket(overrides = {}) {
    return {
        id: overrides.id ?? 1,
        emailId: overrides.emailId ?? 10,
        category: overrides.category ?? null,
        status: overrides.status ?? 'open',
        closedAt: overrides.closedAt ?? null,
        resolvedAt: overrides.resolvedAt ?? null,
        resolutionTime: overrides.resolutionTime ?? null,
        receivedAt: overrides.receivedAt ?? new Date('2026-04-01T00:00:00Z'),
        notes: overrides.notes ?? null,
        updateCalls: [],
        async update(payload) {
            this.updateCalls.push(payload);
            Object.assign(this, payload);
        },
    };
}

test('appendTicketNote dedupes duplicate note content', () => {
    const note = '[系统自动隐藏] spam';
    assert.equal(appendTicketNote(note, note), note);
});

test('hideTicketsForSpam marks tickets as spam and closed', async () => {
    const originalFindAll = EmailTicket.findAll;
    const tickets = [makeTicket({ id: 1 }), makeTicket({ id: 2, category: 'spam', status: 'closed' })];
    EmailTicket.findAll = async () => tickets;

    try {
        const now = new Date('2026-04-15T10:00:00Z');
        const result = await hideTicketsForSpam({
            emailId: 10,
            now,
            note: '[系统自动隐藏] test',
        });

        assert.equal(result.total, 2);
        assert.equal(result.touched, 2);
        assert.equal(tickets[0].category, 'spam');
        assert.equal(tickets[0].status, 'closed');
        assert.equal(tickets[0].closedAt, now);
        assert.match(tickets[0].notes, /系统自动隐藏/);
    } finally {
        EmailTicket.findAll = originalFindAll;
    }
});

test('restoreTicketsFromSpam reopens hidden tickets', async () => {
    const originalFindAll = EmailTicket.findAll;
    const tickets = [makeTicket({ id: 3, category: 'spam', status: 'closed', closedAt: new Date('2026-04-01T00:00:00Z') })];
    EmailTicket.findAll = async () => tickets;

    try {
        const result = await restoreTicketsFromSpam({
            emailId: 11,
            note: '[系统恢复] test',
        });

        assert.equal(result.total, 1);
        assert.equal(result.touched, 1);
        assert.equal(tickets[0].category, null);
        assert.equal(tickets[0].status, 'open');
        assert.equal(tickets[0].closedAt, null);
        assert.match(tickets[0].notes, /系统恢复/);
    } finally {
        EmailTicket.findAll = originalFindAll;
    }
});

test('restoreTicketsFromSpam creates a ticket when none exists', async () => {
    const originalFindAll = EmailTicket.findAll;
    const originalCreate = EmailTicket.create;
    EmailTicket.findAll = async () => [];
    EmailTicket.create = async (payload) => ({ id: 99, ...payload });

    try {
        const result = await restoreTicketsFromSpam({
            emailId: 12,
            note: '[系统恢复] create',
        });

        assert.equal(result.created, 1);
        assert.deepEqual(result.ticketIds, [99]);
    } finally {
        EmailTicket.findAll = originalFindAll;
        EmailTicket.create = originalCreate;
    }
});

test('restoreTicketsFromSpam does not reopen resolved non-spam tickets', async () => {
    const originalFindAll = EmailTicket.findAll;
    const ticket = makeTicket({
        id: 4,
        category: 'account_subscription',
        status: 'resolved',
        resolvedAt: new Date('2026-04-02T00:00:00Z'),
        resolutionTime: 42,
    });
    EmailTicket.findAll = async () => [ticket];

    try {
        const result = await restoreTicketsFromSpam({
            emailId: 13,
            note: '[系统恢复] test',
        });

        assert.equal(result.total, 1);
        assert.equal(result.touched, 1);
        assert.equal(ticket.category, 'account_subscription');
        assert.equal(ticket.status, 'resolved');
        assert.ok(ticket.resolvedAt);
        assert.equal(ticket.resolutionTime, 42);
        assert.match(ticket.notes, /系统恢复/);
    } finally {
        EmailTicket.findAll = originalFindAll;
    }
});
