export type BotNotificationStatus = 'pending' | 'success' | 'failed' | 'unknown';
export type BotNotificationTemplateKind = 'base' | 'analysis';
type BotNotificationAnalysisStatus =
    | 'queued'
    | 'retrying_analysis'
    | 'analyzing'
    | 'succeeded'
    | 'ready_to_send'
    | 'retrying_delivery'
    | 'sending'
    | 'sent'
    | 'failed'
    | 'cancelled'
    | 'unknown'
    | (string & {});
export type BotNotificationRobotStatusFilter = 'all' | 'enabled' | 'disabled' | 'deleted';
type BotNotificationCredentialState = 'missing' | 'configured' | 'invalid';
export type BotNotificationScopeMode = 'all' | 'selected';
type BotNotificationDeliveryStatus =
    | 'waiting_analysis'
    | 'queued'
    | 'sending'
    | 'retrying_delivery'
    | 'sent'
    | 'failed'
    | 'cancelled'
    | 'unknown'
    | (string & {});

interface BotNotificationResult {
    status: BotNotificationStatus;
    at: string | null;
    info: string | null;
    httpStatus?: number | null;
    providerCode?: number | null;
}

interface BotNotificationTestResult extends BotNotificationResult {
    messageType: BotNotificationTemplateKind | null;
}

interface BotNotificationDeliveryResult extends BotNotificationResult {
    businessLine?: string | null;
    count?: number | null;
}

export interface BotNotificationTemplateVariable {
    key: string;
    token: string;
    label: string;
    required: boolean;
    requiredAlternatives?: string[];
    example: string;
}

interface BotNotificationTemplateLimits {
    templateCharacters: number;
    renderedCharacters: number;
}

interface BotNotificationMessageConfig {
    bodyTemplate: string;
    defaultBodyTemplate: string;
    variables: BotNotificationTemplateVariable[];
    limits: BotNotificationTemplateLimits;
    previewText: string;
}

interface BotNotificationModelRoute {
    providerId: string | null;
    model: string | null;
}

interface BotNotificationAnalysisConfig {
    enabled: boolean;
    threshold: number;
    primary: BotNotificationModelRoute;
    fallback: BotNotificationModelRoute;
    messageTemplate: string;
    defaultMessageTemplate: string;
    variables: BotNotificationTemplateVariable[];
    limits: BotNotificationTemplateLimits;
    previewText: string;
}

export interface BotNotificationDeliveryPolicy {
    schedule: 'hourly';
    timezone: 'Asia/Shanghai';
    splitBy: 'business_line';
    historicalIncluded: false;
    retryMode: 'bounded';
}

interface BotNotificationLastAnalysis {
    status: BotNotificationAnalysisStatus;
    at: string | null;
    businessLine: string | null;
    coverage: string | null;
    providerId: string | null;
    model: string | null;
    info: string | null;
}

export interface BotNotificationConfigResponse {
    enabled: boolean;
    configVersion: string;
    webhook: {
        configured: boolean;
        masked: string | null;
    };
    signingSecretConfigured: boolean;
    updatedAt: string | null;
    message: BotNotificationMessageConfig | null;
    analysis: BotNotificationAnalysisConfig | null;
    deliveryPolicy: BotNotificationDeliveryPolicy;
    lastTest: BotNotificationTestResult | null;
    lastDelivery: BotNotificationDeliveryResult | null;
    lastAnalysis: BotNotificationLastAnalysis | null;
}

export interface BotNotificationConfigPayload {
    enabled: boolean;
    expectedConfigVersion: string;
    webhookUrl?: string;
    signingSecret?: string;
    message: {
        bodyTemplate: string;
    };
    analysis: {
        enabled: boolean;
        threshold: number;
        primary: BotNotificationModelRoute;
        fallback: BotNotificationModelRoute;
        messageTemplate: string;
    };
}

export interface BotNotificationPreviewResponse {
    text: string;
    characterCount: number;
    sample: {
        businessLine: string;
        count: string;
        windowStart: string;
        windowEnd: string;
        analysisConclusion?: string;
        dominantIssue?: string;
        dominantCount?: string;
        dominantShare?: string;
        issueBreakdown?: string;
        analysisCoverage?: string;
    } | null;
}

export interface BotNotificationAiProvider {
    id: string;
    name: string;
    models: string[];
}

interface BotNotificationTemplateContract {
    defaultTemplate: string;
    variables: BotNotificationTemplateVariable[];
    limits: BotNotificationTemplateLimits;
}

export interface BotNotificationSettings {
    enabled: boolean;
    configVersion: string;
    activationEpoch: string;
    eligibleFromWindow: string;
    dispatchVersion: 2;
    deliveryPolicy: BotNotificationDeliveryPolicy;
    templates: {
        base: BotNotificationTemplateContract;
        analysis: BotNotificationTemplateContract;
    };
}

export interface BotNotificationVersion {
    id: string;
    baseEnabled: boolean;
    configVersion: string;
    effectiveFromWindow: string;
    scope: {
        mode: BotNotificationScopeMode;
        accountIds: number[];
    };
    message: {
        bodyTemplate: string;
    };
    analysis: {
        threshold: number;
        primary: BotNotificationModelRoute;
        fallback: BotNotificationModelRoute;
        messageTemplate: string;
    };
}

interface BotNotificationAnalysisProgress {
    id: string;
    status: BotNotificationAnalysisStatus;
    progressPhase: string | null;
    nextWorkIndex: number | null;
    sourceEmailCount: number | null;
    analyzedEmailCount: number | null;
    modelUsed: string | null;
    providerUsed: string | null;
    progressUpdatedAt: string | null;
    lastErrorCode: string | null;
}

export interface BotNotificationDelivery {
    id: string;
    batchId: string;
    robotId: string;
    robotName: string;
    groupNote: string | null;
    accountId: number;
    businessLine: string;
    windowStartedAt: string;
    windowClosedAt: string;
    messageType: BotNotificationTemplateKind;
    status: BotNotificationDeliveryStatus;
    attempts: number;
    maxAttempts: number;
    nextRunAt: string | null;
    createdAt: string;
    updatedAt: string;
    sentAt: string | null;
    lastHttpStatus: number | null;
    lastProviderCode: number | null;
    lastErrorCode: string | null;
    lastProviderInfo: string | null;
    analysis: BotNotificationAnalysisProgress | null;
}

export interface BotNotificationTestRecord {
    id: string;
    requestId: string;
    robotId: string;
    messageType: BotNotificationTemplateKind;
    status: BotNotificationStatus;
    requestStartedAt: string | null;
    finishedAt: string | null;
    lastHttpStatus: number | null;
    lastProviderCode: number | null;
    lastErrorCode: string | null;
    lastProviderInfo: string | null;
}

export interface BotNotificationRobot {
    id: string;
    name: string;
    note: string | null;
    enabled: boolean;
    aiEnabled: boolean;
    configVersion: string;
    activationEpoch: string;
    analysisEpoch: string;
    credentialVersion: string;
    eligibleFromWindow: string;
    analysisEligibleFromWindow: string;
    testCooldownUntil: string | null;
    updatedAt: string;
    deletedAt: string | null;
    webhook: {
        configured: boolean;
        masked: string | null;
    };
    signingSecretConfigured: boolean;
    credentialState: BotNotificationCredentialState;
    savedVersion: BotNotificationVersion | null;
    activeVersion: BotNotificationVersion | null;
    effectiveAt: string | null;
    lastDelivery: BotNotificationDelivery | null;
    lastTest: BotNotificationTestRecord | null;
}

export interface BotNotificationBusinessLine {
    id: number;
    externalCode: string;
    displayName: string;
    operational: boolean;
}

export interface BotNotificationListResponse<T> {
    items: T[];
    nextCursor: string | null;
    total: number;
}

export interface BotNotificationRobotListParams {
    q?: string;
    status?: BotNotificationRobotStatusFilter;
    businessLineId?: number | null;
    cursor?: string | null;
    limit?: number;
}

export interface BotNotificationDeliveryListParams {
    robotId?: string;
    accountId?: number | null;
    type?: BotNotificationTemplateKind | 'all';
    status?: BotNotificationDeliveryStatus | 'all';
    from?: string;
    to?: string;
    cursor?: string | null;
    limit?: number;
}

export interface BotNotificationRobotMutationPayload {
    name: string;
    baseEnabled: boolean;
    note: string | null;
    enabled: boolean;
    scope: {
        mode: BotNotificationScopeMode;
        accountIds: number[];
    };
    message: {
        bodyTemplate: string;
    };
    analysis: {
        enabled: boolean;
        threshold: number;
        primary: BotNotificationModelRoute;
        fallback: BotNotificationModelRoute;
        messageTemplate: string;
    };
    webhookUrl?: string;
    signingSecret?: string;
}

export interface BotNotificationRobotUpdatePayload extends BotNotificationRobotMutationPayload {
    expectedConfigVersion: string;
    clearSigningSecret?: boolean;
}

export interface BotNotificationSettingsUpdatePayload {
    expectedConfigVersion: string;
    enabled: boolean;
}

export interface BotNotificationDeleteResponse {
    id: string;
    deletedAt: string;
    cancelledDeliveryCount: number;
}

export interface BotNotificationRobotTestPayload {
    expectedConfigVersion: string;
    messageType: BotNotificationTemplateKind;
    requestId: string;
}
