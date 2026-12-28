import { KeyRound } from 'lucide-react';

interface NotificationCredentialsProps {
    webhookUrl: string;
    signingSecret: string;
    clearSigningSecret?: boolean;
    webhookConfigured: boolean;
    webhookMasked: string | null;
    signingSecretConfigured: boolean;
    webhookError: string | null;
    signingSecretError: string | null;
    disabled: boolean;
    onWebhookUrlChange: (value: string) => void;
    onSigningSecretChange: (value: string) => void;
    onClearSigningSecretChange?: (value: boolean) => void;
}

const WEBHOOK_PLACEHOLDER = 'https://hooks.example.com/services/xxxxxxxx';

export default function NotificationCredentials({
    webhookUrl,
    signingSecret,
    clearSigningSecret = false,
    webhookConfigured,
    webhookMasked,
    signingSecretConfigured,
    webhookError,
    signingSecretError,
    disabled,
    onWebhookUrlChange,
    onSigningSecretChange,
    onClearSigningSecretChange,
}: NotificationCredentialsProps) {
    return (
        <section className="bot-notification-section bot-notification-credentials" aria-labelledby="bot-notification-credentials-title">
            <div className="bot-notification-section-heading">
                <div>
                    <h2 id="bot-notification-credentials-title">
                        <KeyRound size={16} aria-hidden="true" />
                        连接凭据
                    </h2>
                    <p>已保存值不会回填；输入新值才会替换。</p>
                </div>
            </div>
            <div className="bot-notification-credential-grid">
                <div className="bot-notification-field">
                    <label htmlFor="bot-notification-webhook">Webhook 地址</label>
                    <input
                        id="bot-notification-webhook"
                        type="url"
                        value={webhookUrl}
                        disabled={disabled}
                        placeholder={webhookMasked || WEBHOOK_PLACEHOLDER}
                        autoComplete="off"
                        aria-invalid={Boolean(webhookError)}
                        aria-describedby={`bot-notification-webhook-status${webhookError ? ' bot-notification-webhook-error' : ''}`}
                        onChange={event => onWebhookUrlChange(event.target.value)}
                    />
                    <small id="bot-notification-webhook-status">{webhookConfigured ? '已配置，留空保留原值。' : '尚未配置。'}</small>
                    {webhookError && <em id="bot-notification-webhook-error" role="alert">{webhookError}</em>}
                </div>
                <div className="bot-notification-field">
                    <label htmlFor="bot-notification-secret">签名密钥</label>
                    <input
                        id="bot-notification-secret"
                        type="password"
                        value={signingSecret}
                        disabled={disabled || clearSigningSecret}
                        placeholder={
                            clearSigningSecret
                                ? '保存后将清除已保存密钥并切回无签名模式'
                                : signingSecretConfigured
                                    ? '已配置，留空沿用原密钥，输入新值可替换'
                                    : '可选，留空则不附加 HMAC-SHA256 签名'
                        }
                        autoComplete="new-password"
                        aria-invalid={Boolean(signingSecretError)}
                        aria-describedby={`bot-notification-secret-status${signingSecretError ? ' bot-notification-secret-error' : ''}`}
                        onChange={event => onSigningSecretChange(event.target.value)}
                    />
                    <small id="bot-notification-secret-status">
                        {clearSigningSecret
                            ? '保存后将清除已保存的签名密钥，改为无签名模式发送。'
                            : signingSecretConfigured
                                ? '已配置，留空沿用原密钥；页面不会读取或显示密钥。'
                                : '未配置（可选，留空按无签名方式发送）。'}
                    </small>
                    {signingSecretConfigured && onClearSigningSecretChange && (
                        <label className="bot-notification-inline-toggle">
                            <input
                                type="checkbox"
                                checked={clearSigningSecret}
                                disabled={disabled}
                                onChange={event => onClearSigningSecretChange(event.target.checked)}
                            />
                            <span>清除已保存签名密钥（切换为无签名模式）</span>
                        </label>
                    )}
                    {signingSecretError && <em id="bot-notification-secret-error" role="alert">{signingSecretError}</em>}
                </div>
            </div>
        </section>
    );
}
