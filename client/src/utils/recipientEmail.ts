const EMAIL_PATTERN = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+$/;

export function isValidRecipientEmail(value: string): boolean {
    const trimmed = value.trim();
    return Boolean(trimmed) && trimmed.length <= 254 && EMAIL_PATTERN.test(trimmed);
}

export function extractBareRecipient(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const angleMatch = trimmed.match(/<([^<>]+)>$/);
    return (angleMatch ? angleMatch[1] : trimmed).trim();
}
