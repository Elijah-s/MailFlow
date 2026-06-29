function toAddressArray(addressObject) {
    if (!addressObject || !Array.isArray(addressObject.value)) return [];

    return addressObject.value
        .map((item) => String(item?.address || '').trim())
        .filter(Boolean);
}

function formatRecipientAddresses(addressObject) {
    const addresses = toAddressArray(addressObject);
    return addresses.length > 0 ? addresses.join(', ') : null;
}

function extractRecipientFields({ parsed, accountEmail, direction }) {
    const normalizedDirection = direction === 'outgoing' ? 'outgoing' : 'incoming';
    const to = formatRecipientAddresses(parsed?.to);
    const cc = formatRecipientAddresses(parsed?.cc);
    const bcc = formatRecipientAddresses(parsed?.bcc);

    if (normalizedDirection === 'outgoing' && !to && !cc && !bcc) {
        return {
            to: String(accountEmail || ''),
            cc: null,
            bcc: null,
            recipientInfoIncomplete: true,
            recipientInfoReason: 'sent_copy_missing_recipients',
        };
    }

    return {
        to: to ?? (normalizedDirection === 'incoming' ? String(accountEmail || '') : ''),
        cc,
        bcc,
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
    };
}

module.exports = {
    formatRecipientAddresses,
    extractRecipientFields,
};
