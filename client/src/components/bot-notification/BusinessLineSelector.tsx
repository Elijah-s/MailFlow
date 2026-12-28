import type { BotNotificationBusinessLine, BotNotificationScopeMode } from '../../api/client';

interface BusinessLineSelectorProps {
    mode: BotNotificationScopeMode;
    selectedAccountIds: number[];
    businessLines: BotNotificationBusinessLine[];
    disabled: boolean;
    error: string | null;
    onModeChange: (mode: BotNotificationScopeMode) => void;
    onSelectedAccountIdsChange: (accountIds: number[]) => void;
}

interface BusinessLineOption extends BotNotificationBusinessLine {
    retained: boolean;
}

export default function BusinessLineSelector({
    mode,
    selectedAccountIds,
    businessLines,
    disabled,
    error,
    onModeChange,
    onSelectedAccountIdsChange,
}: BusinessLineSelectorProps) {
    const selected = new Set(selectedAccountIds);
    const knownIds = new Set(businessLines.map(line => line.id));
    const retainedLines: BusinessLineOption[] = [...new Set(selectedAccountIds)]
        .filter(accountId => !knownIds.has(accountId))
        .sort((left, right) => left - right)
        .map(accountId => ({
            id: accountId,
            externalCode: `#${accountId}`,
            displayName: '已保存业务线',
            operational: false,
            retained: true,
        }));
    const lineOptions: BusinessLineOption[] = [
        ...businessLines.map(line => ({ ...line, retained: false })),
        ...retainedLines,
    ];

    const toggleAccount = (accountId: number, checked: boolean): void => {
        const next = new Set(selectedAccountIds);
        if (checked) next.add(accountId);
        else next.delete(accountId);
        onSelectedAccountIdsChange([...next].sort((left, right) => left - right));
    };

    return (
        <fieldset className="bot-notification-business-lines" disabled={disabled}>
            <legend>接收业务线</legend>
            <div className="bot-notification-radio-row" role="radiogroup" aria-label="接收范围">
                <label>
                    <input
                        type="radio"
                        name="bot-notification-scope"
                        value="all"
                        checked={mode === 'all'}
                        onChange={() => onModeChange('all')}
                    />
                    <span>全部业务线</span>
                </label>
                <label>
                    <input
                        type="radio"
                        name="bot-notification-scope"
                        value="selected"
                        checked={mode === 'selected'}
                        onChange={() => onModeChange('selected')}
                    />
                    <span>指定业务线</span>
                </label>
            </div>
            {mode === 'all' ? (
                <p className="bot-notification-inline-state">包含后续新增业务线；历史已生成投递不回填。</p>
            ) : (
                <div className="bot-notification-business-line-grid" aria-label="业务线选项">
                    {lineOptions.map(line => {
                        const isSelected = selected.has(line.id);
                        const unavailable = !line.operational || line.retained;
                        return (
                            <label key={line.id} className={unavailable ? 'is-disabled' : undefined}>
                                <input
                                    type="checkbox"
                                    checked={isSelected}
                                    disabled={disabled || (unavailable && !isSelected)}
                                    onChange={event => toggleAccount(line.id, event.target.checked)}
                                />
                                <span>{line.externalCode}</span>
                                <small>{line.displayName}{unavailable ? ' · 不可用' : ''}</small>
                            </label>
                        );
                    })}
                    {lineOptions.length === 0 && <p className="bot-notification-empty-state">当前没有可选业务线。</p>}
                </div>
            )}
            {error && <p className="bot-notification-field-error" role="alert">{error}</p>}
        </fieldset>
    );
}
