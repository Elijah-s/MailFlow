import { BrainCircuit, ChevronDown, Minus, Plus } from 'lucide-react';

import type { BotNotificationAiProvider, BotNotificationTemplateVariable } from '../../api/client';
import NotificationTemplateEditor from './NotificationTemplateEditor';

export interface NotificationRouteDraft {
    providerId: string;
    model: string;
}

interface RouteFieldsProps {
    label: string;
    route: NotificationRouteDraft;
    providers: BotNotificationAiProvider[];
    disabled: boolean;
    optional: boolean;
    error: string | null;
    onChange: (route: NotificationRouteDraft) => void;
}

function RouteFields({ label, route, providers, disabled, optional, error, onChange }: RouteFieldsProps) {
    const selectedProvider = providers.find(provider => provider.id === route.providerId) || null;
    const providerMissing = Boolean(route.providerId && !selectedProvider);
    const modelMissing = Boolean(route.model && !selectedProvider?.models.includes(route.model));

    return (
        <fieldset className="bot-notification-route" disabled={disabled}>
            <legend>{label}</legend>
            <label>
                <span>服务商</span>
                <select
                    aria-label={`${label}服务商`}
                    value={route.providerId}
                    onChange={event => {
                        const providerId = event.target.value;
                        onChange({ providerId, model: '' });
                    }}
                >
                    <option value="">{optional ? '无备用' : '请选择服务商'}</option>
                    {providerMissing && (
                        <option value={route.providerId} disabled>已失效：{route.providerId}</option>
                    )}
                    {providers.map(provider => {
                        const supported = provider.id.length <= 100;
                        return (
                            <option key={provider.id} value={provider.id} disabled={!supported}>
                                {provider.name}{supported ? '' : '（不受支持）'}
                            </option>
                        );
                    })}
                </select>
            </label>
            <label>
                <span>模型</span>
                <select
                    aria-label={`${label}模型`}
                    value={route.model}
                    disabled={disabled || !route.providerId}
                    onChange={event => onChange({ ...route, model: event.target.value })}
                >
                    <option value="">{route.providerId ? '请选择模型' : '先选择服务商'}</option>
                    {modelMissing && (
                        <option value={route.model} disabled>已失效：{route.model}</option>
                    )}
                    {(selectedProvider?.models || []).map(model => (
                        <option key={model} value={model} disabled={model.length > 100}>
                            {model}{model.length <= 100 ? '' : '（不受支持）'}
                        </option>
                    ))}
                </select>
            </label>
            {error && <p className="bot-notification-route-error" role="alert">{error}</p>}
        </fieldset>
    );
}

interface AiAnalysisSettingsProps {
    enabled: boolean;
    expanded: boolean;
    threshold: number;
    primary: NotificationRouteDraft;
    fallback: NotificationRouteDraft;
    providers: BotNotificationAiProvider[];
    modelsLoading: boolean;
    modelsError: string | null;
    routeValidationActive: boolean;
    primaryError: string | null;
    fallbackError: string | null;
    messageTemplate: string;
    defaultMessageTemplate: string;
    variables: BotNotificationTemplateVariable[];
    characterLimit: number;
    templateError: string | null;
    disabled: boolean;
    onEnabledChange: (enabled: boolean) => void;
    onExpandedChange: (expanded: boolean) => void;
    onThresholdChange: (threshold: number) => void;
    onPrimaryChange: (route: NotificationRouteDraft) => void;
    onFallbackChange: (route: NotificationRouteDraft) => void;
    onTemplateChange: (template: string) => void;
}

export default function AiAnalysisSettings({
    enabled,
    expanded,
    threshold,
    primary,
    fallback,
    providers,
    modelsLoading,
    modelsError,
    routeValidationActive,
    primaryError,
    fallbackError,
    messageTemplate,
    defaultMessageTemplate,
    variables,
    characterLimit,
    templateError,
    disabled,
    onEnabledChange,
    onExpandedChange,
    onThresholdChange,
    onPrimaryChange,
    onFallbackChange,
    onTemplateChange,
}: AiAnalysisSettingsProps) {
    const settingsVisible = enabled || expanded;
    const routeSummary = primary.providerId && primary.model
        ? `${primary.providerId} / ${primary.model}`
        : '未选择主模型';

    return (
        <section className="bot-notification-section bot-notification-ai-section" aria-labelledby="bot-notification-ai-title">
            <div className="bot-notification-section-heading">
                <div>
                    <h2 id="bot-notification-ai-title">
                        <BrainCircuit size={16} aria-hidden="true" />
                        高峰 AI 分析
                    </h2>
                    <p>分析完成后独立发送；仅在基础通知开启时等待其发送成功。</p>
                </div>
                <label className="bot-notification-toggle">
                    <span className="bot-notification-visually-hidden">高峰 AI 分析</span>
                    <input
                        type="checkbox"
                        role="switch"
                        aria-label="高峰 AI 分析"
                        checked={enabled}
                        disabled={disabled}
                        onChange={event => {
                            const nextEnabled = event.target.checked;
                            onEnabledChange(nextEnabled);
                            onExpandedChange(nextEnabled);
                        }}
                    />
                    <span aria-hidden="true" />
                </label>
            </div>

            {!enabled && (
                <button
                    type="button"
                    className="bot-notification-ai-summary"
                    disabled={disabled}
                    aria-expanded={settingsVisible}
                    aria-controls="bot-notification-ai-settings"
                    onClick={() => onExpandedChange(!expanded)}
                >
                    <span>
                        <strong>分析已关闭</strong>
                        <small>阈值 {threshold} · {routeSummary}</small>
                    </span>
                    <ChevronDown size={16} className={settingsVisible ? 'is-open' : ''} aria-hidden="true" />
                </button>
            )}

            {settingsVisible && (
                <div id="bot-notification-ai-settings" className="bot-notification-ai-settings">
                    <div className="bot-notification-threshold-row">
                        <div>
                            <label htmlFor="bot-notification-threshold">触发条件</label>
                            <p>每小时数量严格大于阈值时触发。</p>
                        </div>
                        <div className="bot-notification-stepper">
                            <span>每小时数量 &gt;</span>
                            <button
                                type="button"
                                disabled={disabled || threshold <= 1}
                                aria-label="降低高峰分析阈值"
                                title="降低阈值"
                                onClick={() => onThresholdChange(Math.max(1, threshold - 1))}
                            >
                                <Minus size={14} />
                            </button>
                            <input
                                id="bot-notification-threshold"
                                type="number"
                                min={1}
                                max={10000}
                                step={1}
                                value={threshold}
                                disabled={disabled}
                                aria-invalid={!Number.isInteger(threshold) || threshold < 1 || threshold > 10000}
                                onChange={event => onThresholdChange(Number(event.target.value))}
                            />
                            <button
                                type="button"
                                disabled={disabled || threshold >= 10000}
                                aria-label="提高高峰分析阈值"
                                title="提高阈值"
                                onClick={() => onThresholdChange(Math.min(10000, threshold + 1))}
                            >
                                <Plus size={14} />
                            </button>
                        </div>
                    </div>
                    {(!Number.isInteger(threshold) || threshold < 1 || threshold > 10000) && (
                        <p className="bot-notification-field-error" role="alert">阈值必须是 1 到 10000 的整数。</p>
                    )}

                    <div className="bot-notification-route-grid" aria-busy={modelsLoading}>
                        <RouteFields
                            label="主模型"
                            route={primary}
                            providers={providers}
                            disabled={disabled || modelsLoading}
                            optional={false}
                            error={routeValidationActive ? primaryError : null}
                            onChange={onPrimaryChange}
                        />
                        <RouteFields
                            label="备用模型"
                            route={fallback}
                            providers={providers}
                            disabled={disabled || modelsLoading}
                            optional
                            error={routeValidationActive ? fallbackError : null}
                            onChange={onFallbackChange}
                        />
                    </div>
                    {modelsLoading && <p className="bot-notification-inline-state">正在读取可用模型...</p>}
                    {!modelsLoading && modelsError && <p className="bot-notification-field-error" role="alert">{modelsError}</p>}
                    {!modelsLoading && !modelsError && providers.length === 0 && (
                        <p className="bot-notification-empty-state">当前没有可用的 AI 服务商或模型。</p>
                    )}

                    <NotificationTemplateEditor
                        id="bot-notification-analysis-template"
                        title="高峰分析消息"
                        description="使用固定样例预览，不读取生产邮件或调用模型。"
                        value={messageTemplate}
                        defaultValue={defaultMessageTemplate}
                        variables={variables}
                        characterLimit={characterLimit}
                        disabled={disabled}
                        error={templateError}
                        onChange={onTemplateChange}
                    />
                </div>
            )}
        </section>
    );
}
