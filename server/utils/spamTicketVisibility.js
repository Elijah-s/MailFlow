const { EmailTicket } = require('../models');

function appendTicketNote(existing, line) {
    const prev = String(existing || '').trim();
    const next = String(line || '').trim();
    if (!next) return prev || null;
    if (!prev) return next;
    if (prev.includes(next)) return prev;
    return `${prev}\n\n---\n${next}`;
}

async function hideTicketsForSpam({ emailId, now = new Date(), note, transaction } = {}) {
    const tickets = await EmailTicket.findAll({
        where: { emailId },
        transaction,
    });

    let touched = 0;
    for (const ticket of tickets) {
        const updates = {};
        if (ticket.category !== 'spam') updates.category = 'spam';
        if (ticket.status !== 'closed') updates.status = 'closed';
        if (!ticket.closedAt) updates.closedAt = now;

        const mergedNotes = appendTicketNote(ticket.notes, note);
        if (mergedNotes !== (ticket.notes || null)) updates.notes = mergedNotes;

        if (Object.keys(updates).length > 0) {
            await ticket.update(updates, { transaction });
            touched += 1;
        }
    }

    return { total: tickets.length, touched };
}

async function restoreTicketsFromSpam({ emailId, receivedAt, now = new Date(), note, transaction } = {}) {
    const tickets = await EmailTicket.findAll({
        where: { emailId },
        transaction,
    });

    if (tickets.length === 0) {
        const created = await EmailTicket.create({
            emailId,
            receivedAt: receivedAt || now,
            status: 'open',
            notes: note || null,
        }, { transaction });

        return { total: 1, touched: 1, created: 1, ticketIds: [created.id] };
    }

    let touched = 0;
    for (const ticket of tickets) {
        const updates = {};
        const wasSpamHidden = ticket.category === 'spam';

        if (wasSpamHidden) {
            updates.category = null;
            if (ticket.status === 'closed') updates.status = 'open';
            if (ticket.closedAt) updates.closedAt = null;
            if (ticket.resolvedAt) updates.resolvedAt = null;
            if (ticket.resolutionTime) updates.resolutionTime = null;
        }

        const mergedNotes = appendTicketNote(ticket.notes, note);
        if (mergedNotes !== (ticket.notes || null)) updates.notes = mergedNotes;

        if (Object.keys(updates).length > 0) {
            await ticket.update(updates, { transaction });
            touched += 1;
        }
    }

    return { total: tickets.length, touched, created: 0, ticketIds: tickets.map(ticket => ticket.id) };
}

module.exports = {
    appendTicketNote,
    hideTicketsForSpam,
    restoreTicketsFromSpam,
};
