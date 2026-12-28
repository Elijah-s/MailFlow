import type { ReactNode } from 'react';
import { Bot, FileText, Globe, Inbox, Loader } from 'lucide-react';

interface MailDetailStateScreenProps {
    localReplySurface: ReactNode;
    children: ReactNode;
}

function MailDetailStateScreen({ localReplySurface, children }: MailDetailStateScreenProps) {
    return (
        <div className="mail-detail">
            {localReplySurface}
            <div className="mail-detail-empty">{children}</div>
        </div>
    );
}

export function MailDetailNoSelection({ localReplySurface }: { localReplySurface: ReactNode }) {
    return (
        <MailDetailStateScreen localReplySurface={localReplySurface}>
            <div className="mail-detail-empty-panel">
                <div className="mail-detail-empty-mark">
                    <Inbox size={20} />
                </div>
                <div>
                    <h2>等待选择邮件</h2>
                    <p>收件箱已就绪</p>
                </div>
                <div className="mail-detail-empty-rail">
                    <span><FileText size={14} /> 原文</span>
                    <span><Globe size={14} /> 翻译</span>
                    <span><Bot size={14} /> 草稿</span>
                </div>
            </div>
        </MailDetailStateScreen>
    );
}

export function MailDetailLoading({ localReplySurface }: { localReplySurface: ReactNode }) {
    return (
        <MailDetailStateScreen localReplySurface={localReplySurface}>
            <Loader size={20} className="spinning" /> 加载中...
        </MailDetailStateScreen>
    );
}

export function MailDetailError({ localReplySurface, error }: { localReplySurface: ReactNode; error: string }) {
    return (
        <MailDetailStateScreen localReplySurface={localReplySurface}>
            {error}
        </MailDetailStateScreen>
    );
}

export function MailDetailNotFound({ localReplySurface }: { localReplySurface: ReactNode }) {
    return (
        <MailDetailStateScreen localReplySurface={localReplySurface}>
            无法找到这封邮件
        </MailDetailStateScreen>
    );
}
