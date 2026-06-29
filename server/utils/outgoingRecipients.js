function buildManualOutgoingRecipientFields({ to, cc = null, bcc = null }) {
    return {
        to: String(to || '').trim(),
        cc: cc ? String(cc).trim() : null,
        bcc: bcc ? String(bcc).trim() : null,
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
    };
}

function shouldBackfillOutgoingRecipients(email, accountEmail) {
    if (!email || email.direction !== 'outgoing') return false;
    const imapUid = Number.parseInt(String(email.imapUid ?? ''), 10);
    if (!Number.isFinite(imapUid) || imapUid <= 0) return false;

    const normalizedTo = String(email.to || '').trim().toLowerCase();
    const normalizedAccountEmail = String(accountEmail || '').trim().toLowerCase();

    return email.cc == null
        || email.bcc == null
        || email.recipientInfoIncomplete === true
        || (Boolean(normalizedTo) && Boolean(normalizedAccountEmail) && normalizedTo === normalizedAccountEmail);
}

module.exports = {
    buildManualOutgoingRecipientFields,
    shouldBackfillOutgoingRecipients,
};
