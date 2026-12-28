interface ImapIdleConnectionStatus {
    accountId: number;
    email: string;
    connected: boolean;
    isConnecting: boolean;
    reconnectAttempts: number;
    lastActivity: number; // timestamp
}

export interface ImapIdleStatus {
    isRunning: boolean;
    connections: ImapIdleConnectionStatus[];
}
