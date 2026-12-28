import { Loader, Save } from 'lucide-react';

import type { BotNotificationSettings } from '../../api/client';
import NotificationPolicySummary from './NotificationPolicySummary';

interface GlobalSettingsProps {
    settings: BotNotificationSettings;
    draftEnabled: boolean;
    saving: boolean;
    onDraftEnabledChange: (enabled: boolean) => void;
    onSave: () => void;
}

export default function GlobalSettings({ settings, draftEnabled, saving, onDraftEnabledChange, onSave }: GlobalSettingsProps) {
    const dirty = draftEnabled !== settings.enabled;

    return (
        <section className="bot-notification-global-settings" aria-labelledby="bot-notification-global-title">
            <div className="bot-notification-section bot-notification-switch-section">
                <div>
                    <h2 id="bot-notification-global-title">全局设置</h2>
                    <p>时区 Asia/Shanghai · 当前{settings.enabled ? '开启' : '关闭'}。</p>
                </div>
                <label className="bot-notification-toggle bot-notification-toggle-labelled">
                    <span>{draftEnabled ? '服务已开启' : '服务已关闭'}</span>
                    <input
                        type="checkbox"
                        role="switch"
                        aria-label="机器人通知总开关"
                        checked={draftEnabled}
                        disabled={saving}
                        onChange={event => onDraftEnabledChange(event.target.checked)}
                    />
                    <span aria-hidden="true" />
                </label>
            </div>
            <NotificationPolicySummary policy={settings.deliveryPolicy} />
            <div className="bot-notification-action-bar">
                <div className="bot-notification-action-state">
                    <span className={dirty ? 'is-dirty' : undefined}>{dirty ? '全局设置有未保存修改' : `全局版本 v${settings.configVersion}`}</span>
                    <small>关闭后停止待发送通知；重新开启不补发关闭期间的通知。</small>
                </div>
                <button type="button" className="bot-notification-primary" disabled={!dirty || saving} onClick={onSave}>
                    {saving ? <Loader size={15} className="bot-notification-spin" /> : <Save size={15} />}
                    {saving ? '保存中...' : '保存全局设置'}
                </button>
            </div>
        </section>
    );
}
