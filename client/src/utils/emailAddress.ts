export function normalizeEmailAddressForCopy(value: string | null | undefined): string {
    const raw = String(value || '').trim();
    if (!raw || raw.toLowerCase() === 'unknown') return '';

    const angleMatch = raw.match(/<\s*([^<>\s@]+@[^<>\s@]+)\s*>/);
    const directMatch = raw.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    const candidate = angleMatch?.[1] || directMatch?.[0] || '';

    return candidate.trim().toLowerCase();
}
