import type { ReactNode } from 'react';
import type {
    EmailCategory,
    QualityReviewCase,
    QualityReviewCaseDetail,
    QualityReviewHandlerGroup,
    QualityReviewOverviewResponse,
    QualityReviewReviewer,
    QualityReviewResult,
    QualityReviewScope,
    QualityReviewSource,
    QualityReviewStatsResponse,
    QualityReviewStatus,
} from '../../api/client';

export type QualityReviewTab = 'workbench' | 'pool' | 'stats';
export type ReviewerFilter = '' | 'unassigned' | string;
export type ResultFilter = '' | QualityReviewResult;

export interface DropdownOption {
    value: string;
    label: string;
    color?: string;
    icon?: ReactNode;
}

export interface QualityReviewCenterProps {
    accountId: number | null;
    onOpenEmail?: (emailId: number, accountId: number) => void;
    readOnly?: boolean;
}

export interface QualityReviewReferenceData {
    categories: EmailCategory[];
    reviewers: QualityReviewReviewer[];
    categoriesLoading: boolean;
    categoriesError: string | null;
    getCategoryLabel: (value?: string | null) => string;
}

export interface CaseListState {
    cases: QualityReviewCase[];
    total: number;
    page: number;
    loading: boolean;
}

export interface CaseListFilters {
    scope?: QualityReviewScope;
    status?: QualityReviewStatus | '';
    source?: QualityReviewSource | '';
    category?: string;
    reviewerFilter?: ReviewerFilter;
    handlerGroup?: QualityReviewHandlerGroup;
    result?: ResultFilter;
    from?: string;
    to?: string;
}

export interface DetailState {
    detail: QualityReviewCaseDetail | null;
    loading: boolean;
    reviewStatus: QualityReviewStatus;
    reviewResult: QualityReviewResult | '';
    reviewNotes: string;
}

export interface OverviewState {
    overview: QualityReviewOverviewResponse | null;
    loading: boolean;
}

export interface StatsState {
    stats: QualityReviewStatsResponse | null;
    loading: boolean;
}
