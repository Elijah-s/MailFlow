interface OperationalAccountLike {
    id: number;
    email?: string | null;
}

export const ACCOUNT_LIST_REFRESH_EVENT = 'mailflow:accounts-refreshed';

export function getAccountIdFromMailFolder(folder: string): number | null {
    if (!folder || folder.startsWith('all-') || folder.startsWith('my-')) return null;

    const separatorIndex = folder.indexOf('-');
    if (separatorIndex <= 0) return null;

    const accountId = Number.parseInt(folder.slice(0, separatorIndex), 10);
    return Number.isFinite(accountId) ? accountId : null;
}

function hasOperationalAccount(accounts: OperationalAccountLike[], accountId: number | null | undefined) {
    return typeof accountId === 'number' && accounts.some(account => account.id === accountId);
}

export function shouldResetMailFolderForAccounts(folder: string, accounts: OperationalAccountLike[]) {
    const accountId = getAccountIdFromMailFolder(folder);
    return accountId !== null && !hasOperationalAccount(accounts, accountId);
}

export function pickDefaultOperationalAccountId(accounts: OperationalAccountLike[]) {
    if (accounts.length === 0) return null;
    return accounts[0].id;
}

export function resolveOperationalAccountSelection(
    accounts: OperationalAccountLike[],
    currentAccountId: number | null
) {
    if (hasOperationalAccount(accounts, currentAccountId)) return currentAccountId;
    return pickDefaultOperationalAccountId(accounts);
}
