import { CheckCircle, Loader } from 'lucide-react';
import type { QualityReviewResult, QualityReviewStatus } from '../../api/client';
import { QualityReviewDropdown } from './QualityReviewShared';
import type { DropdownOption } from './qualityReviewTypes';

export default function ReviewDecisionBar({
    reviewStatus,
    reviewResult,
    reviewNotes,
    actionLoading,
    readOnlyReason,
    onStatusChange,
    onResultChange,
    onNotesChange,
    onSave,
}: {
    reviewStatus: QualityReviewStatus;
    reviewResult: QualityReviewResult | '';
    reviewNotes: string;
    actionLoading: boolean;
    readOnlyReason?: string | null;
    onStatusChange: (value: QualityReviewStatus) => void;
    onResultChange: (value: QualityReviewResult | '') => void;
    onNotesChange: (value: string) => void;
    onSave: () => void;
}) {
    const statusOptions: DropdownOption[] = [
        { value: 'reviewing', label: '质检中' },
        { value: 'completed', label: '已完成' },
    ];
    const resultOptions: DropdownOption[] = [
        { value: 'passed', label: '通过' },
        { value: 'failed', label: '不通过' },
    ];

    const isReadOnly = Boolean(readOnlyReason);

    return (
        <div className="qr-review-sticky">
            <div className="qr-review-notes">
                {readOnlyReason && <div className="qr-readonly-note">{readOnlyReason}</div>}
                <textarea
                    value={reviewNotes}
                    onChange={event => onNotesChange(event.target.value)}
                    placeholder="质检备注；不通过必须填写原因"
                    disabled={isReadOnly}
                />
            </div>
            <div className="qr-review-actions">
                <div className="qr-review-row">
                    <QualityReviewDropdown
                        value={reviewStatus === 'pending' ? 'reviewing' : reviewStatus}
                        options={statusOptions}
                        placeholder="质检状态"
                        header="质检状态"
                        disabled={isReadOnly}
                        onChange={value => onStatusChange(value as QualityReviewStatus)}
                    />
                    <QualityReviewDropdown
                        value={reviewResult}
                        options={resultOptions}
                        placeholder="质检结论"
                        header="质检结论"
                        disabled={isReadOnly}
                        onChange={value => onResultChange(value as QualityReviewResult | '')}
                        onClear={() => onResultChange('')}
                        clearLabel="清空质检结论"
                    />
                </div>
                <button className="qr-button primary" onClick={onSave} disabled={actionLoading || isReadOnly}>
                    {actionLoading ? <Loader size={15} /> : <CheckCircle size={15} />} 保存质检结果
                </button>
            </div>
        </div>
    );
}
