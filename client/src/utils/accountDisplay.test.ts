import { describe, expect, it } from 'vitest';

import { getAccountTabLabel, getExternalCodeDisplayLabel } from './accountDisplay';

describe('account display labels', () => {
    it('formats external codes consistently', () => {
        expect(getExternalCodeDisplayLabel('ALPHA')).toBe('ALPHA');
        expect(getExternalCodeDisplayLabel('BETA')).toBe('BETA');
        expect(getAccountTabLabel({ email: 'support@beta.example.com', externalCode: 'BETA' })).toBe('BETA');
    });

    it('falls back to domain prefix for tabs when externalCode is missing', () => {
        expect(getExternalCodeDisplayLabel(null)).toBe('未知');
        expect(getExternalCodeDisplayLabel(undefined)).toBe('未知');
        expect(getAccountTabLabel({ email: 'support@beta.example.com', externalCode: null })).toBe('BETA');
    });
});
