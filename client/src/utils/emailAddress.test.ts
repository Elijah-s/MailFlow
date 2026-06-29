import { describe, expect, it } from 'vitest';

import { normalizeEmailAddressForCopy } from './emailAddress';

describe('normalizeEmailAddressForCopy', () => {
    it('lowercases direct email addresses', () => {
        expect(normalizeEmailAddressForCopy('User.Name+Tag@Example.COM')).toBe('user.name+tag@example.com');
    });

    it('extracts and lowercases formatted email addresses', () => {
        expect(normalizeEmailAddressForCopy('User Name <USER@Example.COM>')).toBe('user@example.com');
    });

    it('returns empty string for unknown or missing values', () => {
        expect(normalizeEmailAddressForCopy('unknown')).toBe('');
        expect(normalizeEmailAddressForCopy(null)).toBe('');
    });
});
