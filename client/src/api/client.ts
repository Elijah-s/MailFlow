import { aiApi } from './ai';
import { analyticsScopesApi } from './analyticsScopes';
import { authApi } from './auth';
import { botNotificationApi } from './botNotification';
import { categoriesApi } from './categories';
import { disputeApi } from './dispute';
import { externalApiApi } from './externalApi';
import { imapApi } from './imap';
import { mailApi } from './mail';
import { outboundApi } from './outbound';
import { qualityReviewApi } from './qualityReview';
import { replyAuditApi } from './replyAudit';
import { replyFaqApi } from './replyFaq';
import { usersApi } from './users';

export type { PermissionKey } from '../auth/authorization';

export type {
    Agent,
    Email,
    EmailCategory,
    EmailListItem,
    MailAccount,
    SearchParams,
    SearchResult,
    SenderNoteResponse,
    ThreadSummaryResponse,
} from './types/mail';

export type {
    QualityReviewCase,
    QualityReviewCaseDetail,
    QualityReviewEmailSummary,
    QualityReviewHandlerGroup,
    QualityReviewHandlerOption,
    QualityReviewOverviewResponse,
    QualityReviewResult,
    QualityReviewReviewer,
    QualityReviewScope,
    QualityReviewSource,
    QualityReviewStatsResponse,
    QualityReviewStatus,
} from './types/qualityReview';

export type {
    ReplyAuditFilters,
    ReplyAuditMessage,
    ReplyAuditMessageType,
    ReplyAuditMessagesResponse,
    ReplyAuditSource,
    ReplyAuditSummary,
} from './types/replyAudit';

export type {
    ReplyFaqAccountSummary,
    ReplyFaqAvailableResponse,
    ReplyFaqItem,
    ReplyFaqRevision,
    ReplyFaqUpsertPayload,
} from './types/replyFaq';

export type {
    BotNotificationAiProvider,
    BotNotificationBusinessLine,
    BotNotificationDelivery,
    BotNotificationDeliveryPolicy,
    BotNotificationListResponse,
    BotNotificationRobot,
    BotNotificationRobotListParams,
    BotNotificationRobotMutationPayload,
    BotNotificationRobotStatusFilter,
    BotNotificationRobotUpdatePayload,
    BotNotificationScopeMode,
    BotNotificationSettings,
    BotNotificationStatus,
    BotNotificationTemplateKind,
    BotNotificationTemplateVariable,
    BotNotificationTestRecord,
    BotNotificationVersion,
} from './types/botNotification';

export type {
    AdditionalSupportAccess,
    EffectivePermissionSummary,
    PermissionCatalogItem,
    PersonnelAuthorizationAuditLog,
    PersonnelGroup,
    PersonnelGroupPosition,
    PersonnelOverrideEffect,
    UserInfo,
} from './types/user';

export type { ExternalApiKey, ExternalApiLog } from './types/externalApi';
export type {
    AnalyticsScopeAccount,
    AnalyticsScopesOverview,
} from './types/analyticsScopes';

export type { ImapIdleStatus } from './types/imap';

export { BotNotificationApiError } from './botNotificationSupport';
export { SmartPolishApiError } from './ai';
export { OutboundSendApiError } from './outbound';

export const api = {
    ...mailApi,
    ...qualityReviewApi,
    ...replyFaqApi,
    ...outboundApi,
    ...aiApi,
    ...analyticsScopesApi,
    ...authApi,
    ...categoriesApi,
    ...botNotificationApi,
    ...replyAuditApi,
    ...usersApi,
    ...disputeApi,
    ...externalApiApi,
    ...imapApi,
};
