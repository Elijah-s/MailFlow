import { Bot, X } from 'lucide-react';
import './DraftApproval.css';

export default function DraftApproval() {
    return (
        <div className="draft-approval">
            <div className="draft-approval-header">
                <div>
                    <h1>旧 AI 草稿审批已停用</h1>
                    <p>请使用 AutoReply v3 控制台处理审批任务。旧入口不会生成、重生成、审批或发送草稿。</p>
                </div>
            </div>

            <div className="draft-alert error">
                <X size={15} />
                <span>Legacy DraftReply API 已返回 410，避免绕过 AutoReply v3 审批、反馈和学习闭环。</span>
            </div>

            <div className="draft-empty">
                <Bot size={24} />
                <span>当前可用入口：左侧导航“自动回复”中的 AutoReply v3 审批队列。</span>
            </div>
        </div>
    );
}
