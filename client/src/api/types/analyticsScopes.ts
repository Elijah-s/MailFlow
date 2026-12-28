export interface AnalyticsScopeAccount {
    id: number;
    email: string;
    externalCode: string | null;
    isActive: boolean;
}

interface AnalyticsScopeGroup {
    id: number;
    key: string;
    name: string;
    kind: string;
    memberCount: number;
    accountIds: number[];
}

interface AnalyticsScopeUser {
    id: number;
    username: string;
    displayName: string;
    employeeId: string | null;
    primaryGroupId: number | null;
    primaryGroupName: string | null;
    directAccountIds: number[];
    inheritedAccountIds: number[];
    effectiveAccountIds: number[];
}

export interface AnalyticsScopesOverview {
    accounts: AnalyticsScopeAccount[];
    groups: AnalyticsScopeGroup[];
    users: AnalyticsScopeUser[];
}
