import { describe, expect, it } from 'vitest';

import {
    getAccountIdFromMailFolder,
    pickDefaultOperationalAccountId,
    resolveOperationalAccountSelection,
    shouldResetMailFolderForAccounts,
} from './accountLifecycle';

describe('account lifecycle selection helpers', () => {
    const accounts = [
        { id: 2, email: 'support@alpha.example.com' },
        { id: 3, email: 'contact@beta.example.com' },
    ];

    it('extracts scoped account ids only from account folder keys', () => {
        expect(getAccountIdFromMailFolder('12-INBOX')).toBe(12);
        expect(getAccountIdFromMailFolder('all-INBOX')).toBeNull();
        expect(getAccountIdFromMailFolder('my-tasks')).toBeNull();
        expect(getAccountIdFromMailFolder('')).toBeNull();
        expect(getAccountIdFromMailFolder('abc-INBOX')).toBeNull();
    });

    it('detects when the current mail folder points at a removed account', () => {
        expect(shouldResetMailFolderForAccounts('2-INBOX', accounts)).toBe(false);
        expect(shouldResetMailFolderForAccounts('1-INBOX', accounts)).toBe(true);
        expect(shouldResetMailFolderForAccounts('all-INBOX', accounts)).toBe(false);
    });

    it('picks the first operational account as dashboard default', () => {
        expect(pickDefaultOperationalAccountId(accounts)).toBe(2);
        expect(pickDefaultOperationalAccountId([{ id: 8, email: 'ops@example.com' }])).toBe(8);
        expect(pickDefaultOperationalAccountId([])).toBeNull();
    });

    it('preserves valid dashboard selection and replaces stale selection', () => {
        expect(resolveOperationalAccountSelection(accounts, 2)).toBe(2);
        expect(resolveOperationalAccountSelection(accounts, 3)).toBe(3);
        expect(resolveOperationalAccountSelection(accounts, 99)).toBe(2);
        expect(resolveOperationalAccountSelection([], 2)).toBeNull();
    });
});
