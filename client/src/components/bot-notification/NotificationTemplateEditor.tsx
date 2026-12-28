import { FileText, RotateCcw } from 'lucide-react';
import { useRef } from 'react';

import type { BotNotificationTemplateVariable } from '../../api/client';
import { getRequiredVariableGroups } from './templateRequirements';

interface NotificationTemplateEditorProps {
    id: string;
    title: string;
    description: string;
    value: string;
    defaultValue: string;
    variables: BotNotificationTemplateVariable[];
    characterLimit: number;
    disabled: boolean;
    error: string | null;
    onChange: (value: string) => void;
}

export default function NotificationTemplateEditor({
    id,
    title,
    description,
    value,
    defaultValue,
    variables,
    characterLimit,
    disabled,
    error,
    onChange,
}: NotificationTemplateEditorProps) {
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const characterCount = Array.from(value).length;
    const errorId = `${id}-error`;
    const metaId = `${id}-meta`;
    const requiredGroups = getRequiredVariableGroups(variables);

    const insertVariable = (token: string): void => {
        const textarea = textareaRef.current;
        const start = textarea?.selectionStart ?? value.length;
        const end = textarea?.selectionEnd ?? value.length;
        const nextValue = `${value.slice(0, start)}${token}${value.slice(end)}`;
        onChange(nextValue);

        if (textarea) {
            textarea.value = nextValue;
            textarea.focus();
            const caret = start + token.length;
            textarea.setSelectionRange(caret, caret);
        }
    };

    return (
        <div className="bot-notification-template-editor">
            <div className="bot-notification-section-heading">
                <div>
                    <h2>
                        <FileText size={16} aria-hidden="true" />
                        {title}
                    </h2>
                    <p>{description}</p>
                </div>
                <button
                    type="button"
                    className="bot-notification-icon-button"
                    disabled={disabled || value === defaultValue}
                    aria-label={`恢复${title}默认模板`}
                    title="恢复系统默认模板，仅修改当前草稿"
                    onClick={() => onChange(defaultValue)}
                >
                    <RotateCcw size={15} />
                </button>
            </div>

            <div className="bot-notification-variable-list" aria-label={`${title}可用变量`}>
                {variables.map(variable => {
                    const group = requiredGroups.find(candidates => candidates.some(candidate => candidate.key === variable.key));
                    const hasAlternatives = Boolean(group && group.length > 1);
                    const requirement = group
                        ? hasAlternatives ? `；必填组，任选其一：${group.map(candidate => candidate.label).join(' / ')}` : '；必填'
                        : '';
                    return (
                        <button
                            type="button"
                            key={variable.key}
                            disabled={disabled}
                            title={`${variable.label}，示例：${variable.example}${requirement}`}
                            aria-label={`插入${variable.label}变量`}
                            onClick={() => insertVariable(variable.token)}
                        >
                            <span>{variable.label}</span>
                            {group && <i aria-label={hasAlternatives ? '必填组，任选其一' : '必填'}>{hasAlternatives ? '任选其一' : '必填'}</i>}
                        </button>
                    );
                })}
            </div>

            <label className="bot-notification-visually-hidden" htmlFor={id}>{title}</label>
            <textarea
                ref={textareaRef}
                id={id}
                value={value}
                disabled={disabled}
                rows={title === '高峰分析消息' ? 9 : 6}
                spellCheck={false}
                aria-invalid={Boolean(error)}
                aria-describedby={`${metaId}${error ? ` ${errorId}` : ''}`}
                onChange={event => onChange(event.target.value)}
            />
            <div className="bot-notification-template-meta" id={metaId}>
                <span>纯文本模板</span>
                <span className={characterCount > characterLimit ? 'is-error' : ''}>
                    {characterCount} / {characterLimit}
                </span>
            </div>
            {error && <p className="bot-notification-field-error" id={errorId}>{error}</p>}
        </div>
    );
}
