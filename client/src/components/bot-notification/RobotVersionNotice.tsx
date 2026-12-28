import { Clock3, GitCompareArrows } from 'lucide-react';

import type { BotNotificationRobot } from '../../api/client';

interface RobotVersionNoticeProps {
    robot: BotNotificationRobot | null;
    isNew: boolean;
}

function formatDateTime(value: string | null): string {
    if (!value) return '暂无';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '暂无';
    return date.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).replace(',', '');
}

export default function RobotVersionNotice({ robot, isNew }: RobotVersionNoticeProps) {
    if (isNew || !robot) {
        return (
            <aside className="bot-notification-version-notice">
                <Clock3 size={15} aria-hidden="true" />
                <span>新增机器人默认停用；启用后从下一完整自然小时开始统计，不补发过去窗口。</span>
            </aside>
        );
    }

    const savedVersion = robot.savedVersion?.configVersion || robot.configVersion;
    const activeVersion = robot.activeVersion?.configVersion || null;
    const pending = Boolean(activeVersion && activeVersion !== savedVersion);

    return (
        <aside className={`bot-notification-version-notice${pending ? ' pending' : ''}`}>
            <GitCompareArrows size={15} aria-hidden="true" />
            <span className="bot-notification-version-line">
                <strong>已保存版本 v{savedVersion}</strong>
                <span>{activeVersion ? `当前生效版本 v${activeVersion}` : '当前暂无生效版本'}</span>
                {robot.effectiveAt && <span>{formatDateTime(robot.effectiveAt)}生效</span>}
            </span>
        </aside>
    );
}
