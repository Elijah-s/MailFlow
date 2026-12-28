import { AlertTriangle, Loader, Trash2, X } from 'lucide-react';

import type { BotNotificationRobot } from '../../api/client';

interface RobotDeleteDialogProps {
    robot: BotNotificationRobot;
    busy: boolean;
    onCancel: () => void;
    onConfirm: (robot: BotNotificationRobot) => void;
}

export default function RobotDeleteDialog({ robot, busy, onCancel, onConfirm }: RobotDeleteDialogProps) {
    return (
        <div className="bot-notification-dialog-backdrop" role="presentation">
            <section className="bot-notification-dialog" role="dialog" aria-modal="true" aria-labelledby="bot-notification-delete-title">
                <div className="bot-notification-dialog-heading">
                    <span className="bot-notification-danger-icon" aria-hidden="true"><AlertTriangle size={18} /></span>
                    <div>
                        <h2 id="bot-notification-delete-title">删除机器人</h2>
                        <p>删除后停止后续发送，历史投递记录保留。</p>
                    </div>
                </div>
                <div className="bot-notification-delete-target">
                    <strong>{robot.name}</strong>
                    <span>ID {robot.id} · v{robot.configVersion}</span>
                    {robot.note && <small>{robot.note}</small>}
                </div>
                <div className="bot-notification-dialog-actions">
                    <button type="button" className="bot-notification-secondary" disabled={busy} onClick={onCancel}>
                        <X size={15} />取消删除
                    </button>
                    <button
                        type="button"
                        className="bot-notification-danger"
                        disabled={busy}
                        aria-label={`确认删除${robot.name}`}
                        onClick={() => onConfirm(robot)}
                    >
                        {busy ? <Loader size={15} className="bot-notification-spin" /> : <Trash2 size={15} />}
                        {busy ? '删除中...' : '确认删除'}
                    </button>
                </div>
            </section>
        </div>
    );
}
