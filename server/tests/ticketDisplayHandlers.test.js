const test = require('node:test');
const assert = require('node:assert/strict');

const { _internal } = require('../routes/tickets');

const { applyTicketDisplayHandlers } = _internal;

function makeTicket(overrides = {}) {
    return {
        id: 100,
        emailId: 200,
        email: { id: 200 },
        assignee: null,
        ...overrides,
    };
}

test('ticket handler display prefers first outgoing reply sender', () => {
    const [ticket] = applyTicketDisplayHandlers(
        [makeTicket({ assignee: { id: 2, displayName: '指派人' } })],
        [
            {
                id: 11,
                replyTo: 200,
                sentAt: '2026-06-17T10:00:00Z',
                createdAt: '2026-06-17T10:00:00Z',
                sender: { id: 1, displayName: '回复人' },
            },
        ],
        [
            {
                id: 21,
                ticketId: 100,
                eventAt: '2026-06-17T11:00:00Z',
                actor: { id: 3, displayName: '事件人' },
            },
        ],
    );

    assert.deepEqual(ticket.replier, { id: 1, displayName: '回复人' });
    assert.deepEqual(ticket.handler, { id: 1, displayName: '回复人' });
    assert.equal(ticket.handlerSource, 'reply');
});

test('ticket handler display uses assignee before event actor when no reply exists', () => {
    const [ticket] = applyTicketDisplayHandlers(
        [makeTicket({ assignee: { id: 2, displayName: '指派人' } })],
        [],
        [
            {
                id: 21,
                ticketId: 100,
                eventAt: '2026-06-17T11:00:00Z',
                actor: { id: 3, displayName: '事件人' },
            },
        ],
    );

    assert.equal(ticket.replier, null);
    assert.deepEqual(ticket.handler, { id: 2, displayName: '指派人' });
    assert.equal(ticket.handlerSource, 'assignment');
});

test('ticket handler display falls back to latest handling event actor', () => {
    const [ticket] = applyTicketDisplayHandlers(
        [makeTicket()],
        [],
        [
            {
                id: 21,
                ticketId: 100,
                eventAt: '2026-06-17T10:00:00Z',
                actor: { id: 3, displayName: '旧事件人' },
            },
            {
                id: 22,
                ticketId: 100,
                eventAt: '2026-06-17T11:00:00Z',
                actor: { id: 4, displayName: '最新事件人' },
            },
        ],
    );

    assert.equal(ticket.replier, null);
    assert.deepEqual(ticket.handler, { id: 4, displayName: '最新事件人' });
    assert.equal(ticket.handlerSource, 'event');
});

test('ticket handler display stays null when no reliable source exists', () => {
    const [ticket] = applyTicketDisplayHandlers([makeTicket()], [], []);

    assert.equal(ticket.replier, null);
    assert.equal(ticket.handler, null);
    assert.equal(ticket.handlerSource, null);
});
