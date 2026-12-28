// Private builders only take fixed identifiers. Keep in sync with senderNoteService.normalizeCustomerEmail.
function customerAddress(alias) {
    const raw = `CASE WHEN ${alias}."direction" = 'outgoing' THEN
        CASE WHEN ${alias}."replyTo" IS NOT NULL THEN (
            SELECT src."from" FROM "Emails" AS src
            WHERE src."id" = ${alias}."replyTo" AND src."accountId" = ${alias}."accountId"
              AND (src."direction" IS NULL OR src."direction" = 'incoming')
        ) WHEN ${alias}."to" !~ '[^,;[:space:]][^,;]*[,;]+[[:space:],;]*[^,;[:space:]]' THEN ${alias}."to" END
        ELSE ${alias}."from" END`;
    return `(SELECT min(lower(parts[1]))
        FROM regexp_matches(${raw}, '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}', 'g') AS parts
        HAVING count(DISTINCT lower(parts[1])) = 1
           AND min(parts[1]) NOT LIKE '%..%' AND min(parts[1]) NOT LIKE '%@.%')`;
}

function senderNoteExists(alias, search = false) {
    return `EXISTS (
        SELECT 1 FROM "SenderNotes" AS sn
        WHERE sn."accountId" = ${alias}."accountId"
          AND sn."normalizedSenderEmail" = ${customerAddress(alias)}
          AND btrim(sn."note") <> '' AND sn."note" ~ '[^[:space:]]'
          ${search ? 'AND sn."note" ILIKE $senderNotePattern' : ''}
    )`;
}

function hasNotes(alias) {
    return `((${alias}."notes" IS NOT NULL AND btrim(${alias}."notes") <> ''
        AND ${alias}."notes" ~ '[^[:space:]]') OR ${senderNoteExists(alias)})`;
}

const emailHasNotes = hasNotes('"Email"');
const ticketHasNotes = hasNotes('"email"');
const senderNoteSearch = senderNoteExists('"Email"', true);

module.exports = { emailHasNotes, ticketHasNotes, senderNoteSearch };
