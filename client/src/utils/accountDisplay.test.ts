import { describe, expect, it } from 'vitest';

import { getAccountTabLabel, getExternalCodeDisplayLabel } from './accountDisplay';

describe('account display labels', () => {
    it('formats known external codes consistently', () => {
        expect(getExternalCodeDisplayLabel('ACCOUNT_A')).toBe('ACCOUN');
        expect(getExternalCodeDisplayLabel('ACCOUNT_C')).toBe('ACCOUN');
        expect(getAccountTabLabel({ email: 'support@example-c.test', externalCode: 'ACCOUNT_C' })).toBe('ACCOUN');
    });

    it('does not infer business-line labels from email when externalCode is missing', () => {
        expect(getExternalCodeDisplayLabel(null)).toBe('未知');
        expect(getExternalCodeDisplayLabel(undefined)).toBe('未知');
        expect(getAccountTabLabel({ email: 'support@example-c.test', externalCode: null })).toBe('EXAMPL');
    });
});
