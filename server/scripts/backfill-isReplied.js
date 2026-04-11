/**
 * Backfill isReplied for historical emails
 * 
 * This script identifies incoming emails that have been replied to
 * by matching outgoing emails with their original incoming emails.
 * 
 * Matching strategies:
 * 1. Subject matching: outgoing subject starts with "Re:" and matches incoming subject
 * 2. Same account: reply must be from the same email account
 * 
 * Usage:
 *   DRY_RUN=true node server/scripts/backfill-isReplied.js   # Preview only
 *   DRY_RUN=false node server/scripts/backfill-isReplied.js  # Actually update
 */

const { Email, sequelize } = require('../models');
const { Op } = require('sequelize');

async function backfillIsReplied() {
    const dryRun = process.env.DRY_RUN !== 'false';

    try {
        console.log('[Backfill isReplied] Start');
        console.log(`[Backfill isReplied] dryRun=${dryRun}`);

        // Step 1: Get all outgoing emails (replies sent from system)
        const outgoingEmails = await Email.findAll({
            where: {
                direction: 'outgoing',
            },
            attributes: ['id', 'accountId', 'subject', 'to', 'receivedAt'],
            raw: true,
        });

        console.log(`[Backfill isReplied] Found ${outgoingEmails.length} outgoing emails`);

        // Step 2: Build a set of normalized subjects from outgoing emails
        // Extract the original subject by removing "Re:", "Fwd:" prefixes
        const normalizeSubject = (subject) => {
            if (!subject) return '';
            return subject
                .replace(/^(Re:\s*|Fwd:\s*|FW:\s*|RE:\s*)+/gi, '')
                .trim()
                .toLowerCase();
        };

        // Group outgoing emails by accountId and normalized subject
        const outgoingMap = new Map(); // key: `${accountId}::${normalizedSubject}` -> earliest outgoing date
        for (const email of outgoingEmails) {
            const normalized = normalizeSubject(email.subject);
            if (!normalized) continue;

            const key = `${email.accountId}::${normalized}`;
            const existingDate = outgoingMap.get(key);
            const currentDate = new Date(email.receivedAt);

            if (!existingDate || currentDate < existingDate) {
                outgoingMap.set(key, currentDate);
            }
        }

        console.log(`[Backfill isReplied] Unique outgoing subjects (per account): ${outgoingMap.size}`);

        // Step 3: Find incoming emails that match and are not yet marked as replied
        const incomingEmails = await Email.findAll({
            where: {
                direction: 'incoming',
                isReplied: { [Op.or]: [false, null] },
            },
            attributes: ['id', 'accountId', 'subject', 'receivedAt'],
            raw: true,
        });

        console.log(`[Backfill isReplied] Found ${incomingEmails.length} incoming emails not marked as replied`);

        // Step 4: Match incoming emails with outgoing emails
        const toUpdate = [];
        for (const email of incomingEmails) {
            const normalized = normalizeSubject(email.subject);
            if (!normalized) continue;

            const key = `${email.accountId}::${normalized}`;
            const outgoingDate = outgoingMap.get(key);

            // Match if there's an outgoing email with same normalized subject from same account
            // and the outgoing email was sent AFTER the incoming email was received
            if (outgoingDate) {
                const incomingDate = new Date(email.receivedAt);
                if (outgoingDate >= incomingDate) {
                    toUpdate.push({
                        id: email.id,
                        subject: email.subject,
                        receivedAt: email.receivedAt,
                    });
                }
            }
        }

        console.log(`[Backfill isReplied] Emails to mark as replied: ${toUpdate.length}`);

        if (toUpdate.length > 0) {
            console.log('[Backfill isReplied] Sample matches (first 10):');
            toUpdate.slice(0, 10).forEach((e, i) => {
                console.log(`  ${i + 1}. [ID ${e.id}] ${e.subject}`);
            });
        }

        if (dryRun) {
            console.log('[Backfill isReplied] DRY_RUN enabled, skipping updates.');
            return;
        }

        // Step 5: Update emails
        const ids = toUpdate.map(e => e.id);
        const [updatedCount] = await Email.update(
            { isReplied: true },
            { where: { id: { [Op.in]: ids } } }
        );

        console.log(`[Backfill isReplied] Updated ${updatedCount} emails`);

    } catch (error) {
        console.error('[Backfill isReplied] Error:', error);
        process.exitCode = 1;
    } finally {
        await sequelize.close();
    }
}

backfillIsReplied();
