/**
 * Backfill assignedTo for EmailTickets based on reply emails
 * 
 * This script identifies who actually handled emails by looking at
 * outgoing reply emails and updating the corresponding ticket's assignedTo field.
 * 
 * Logic:
 * 1. Find all outgoing emails with sentBy (user who sent the reply)
 * 2. Find the original incoming email via replyTo
 * 3. Find the corresponding EmailTicket
 * 4. Update ticket's assignedTo if not already set
 * 
 * Usage:
 *   DRY_RUN=true node server/scripts/backfill-assignedTo.js   # Preview only
 *   DRY_RUN=false node server/scripts/backfill-assignedTo.js  # Actually update
 */

const { Email, EmailTicket, User, sequelize } = require('../models');
const { Op } = require('sequelize');

async function backfillAssignedTo() {
    const dryRun = process.env.DRY_RUN !== 'false';

    try {
        console.log('[Backfill assignedTo] Start');
        console.log(`[Backfill assignedTo] dryRun=${dryRun}`);

        // Step 1: Get all outgoing emails with sentBy (replies sent from system)
        const outgoingEmails = await Email.findAll({
            where: {
                direction: 'outgoing',
                sentBy: { [Op.not]: null },
                replyTo: { [Op.not]: null },
            },
            attributes: ['id', 'replyTo', 'sentBy', 'subject', 'receivedAt'],
            raw: true,
        });

        console.log(`[Backfill assignedTo] Found ${outgoingEmails.length} outgoing emails with sentBy`);

        if (outgoingEmails.length === 0) {
            console.log('[Backfill assignedTo] No outgoing emails found. Exiting.');
            return;
        }

        // Step 2: Get user display names for logging
        const userIds = [...new Set(outgoingEmails.map(e => e.sentBy))];
        const users = await User.findAll({
            where: { id: { [Op.in]: userIds } },
            attributes: ['id', 'displayName', 'role'],
            raw: true,
        });
        const userMap = new Map(users.map(u => [u.id, u]));

        // Step 3: Group by replyTo to find earliest reply for each incoming email
        // (if same email was replied multiple times, use the first replier)
        const replyToMap = new Map(); // replyTo emailId -> { sentBy, receivedAt }
        for (const email of outgoingEmails) {
            const existing = replyToMap.get(email.replyTo);
            const currentDate = new Date(email.receivedAt);

            if (!existing || currentDate < new Date(existing.receivedAt)) {
                replyToMap.set(email.replyTo, {
                    sentBy: email.sentBy,
                    receivedAt: email.receivedAt,
                    subject: email.subject,
                });
            }
        }

        console.log(`[Backfill assignedTo] Unique original emails replied: ${replyToMap.size}`);

        // Step 4: Find tickets that need updating
        const originalEmailIds = [...replyToMap.keys()];
        const tickets = await EmailTicket.findAll({
            where: {
                emailId: { [Op.in]: originalEmailIds },
                assignedTo: null, // Only update if not already assigned
            },
            attributes: ['id', 'emailId'],
            raw: true,
        });

        console.log(`[Backfill assignedTo] Tickets without assignedTo: ${tickets.length}`);

        // Step 5: Build update list
        const toUpdate = [];
        for (const ticket of tickets) {
            const replyInfo = replyToMap.get(ticket.emailId);
            if (replyInfo) {
                const user = userMap.get(replyInfo.sentBy);
                toUpdate.push({
                    ticketId: ticket.id,
                    emailId: ticket.emailId,
                    assignedTo: replyInfo.sentBy,
                    userName: user?.displayName || `User#${replyInfo.sentBy}`,
                    userRole: user?.role || 'unknown',
                    subject: replyInfo.subject,
                });
            }
        }

        console.log(`[Backfill assignedTo] Tickets to update: ${toUpdate.length}`);

        if (toUpdate.length > 0) {
            // Group by user for summary
            const byUser = new Map();
            for (const item of toUpdate) {
                const key = item.userName;
                byUser.set(key, (byUser.get(key) || 0) + 1);
            }

            console.log('\n[Backfill assignedTo] Summary by handler:');
            for (const [name, count] of byUser.entries()) {
                console.log(`  ${name}: ${count} tickets`);
            }

            console.log('\n[Backfill assignedTo] Sample matches (first 10):');
            toUpdate.slice(0, 10).forEach((item, i) => {
                console.log(`  ${i + 1}. Ticket#${item.ticketId} -> ${item.userName} (${item.userRole})`);
            });
        }

        if (dryRun) {
            console.log('\n[Backfill assignedTo] DRY_RUN enabled, skipping updates.');
            return;
        }

        // Step 6: Update tickets
        let updatedCount = 0;
        for (const item of toUpdate) {
            await EmailTicket.update(
                { assignedTo: item.assignedTo },
                { where: { id: item.ticketId } }
            );
            updatedCount++;
        }

        console.log(`\n[Backfill assignedTo] Updated ${updatedCount} tickets`);

    } catch (error) {
        console.error('[Backfill assignedTo] Error:', error);
        process.exitCode = 1;
    } finally {
        await sequelize.close();
    }
}

backfillAssignedTo();
