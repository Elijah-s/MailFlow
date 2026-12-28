import type { ReactNode } from 'react';
import type {
    EmailCategory,
    QualityReviewHandlerOption,
    QualityReviewReviewer,
} from '../../api/client';

export type QualityReviewTab = 'workbench' | 'details' | 'pool' | 'stats';
export type ReviewerFilter = '' | 'unassigned' | string;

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
    currentUserId?: number | null;
}

export interface QualityReviewReferenceData {
    categories: EmailCategory[];
    reviewers: QualityReviewReviewer[];
    handlers?: QualityReviewHandlerOption[];
    categoriesLoading: boolean;
    categoriesError: string | null;
    getCategoryLabel: (value?: string | null) => string;
}