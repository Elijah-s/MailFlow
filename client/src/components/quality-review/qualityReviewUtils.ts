import type { QualityReviewCase, QualityReviewEmailSummary } from '../../api/client';

export function formatDate(value?: string | null) {
    if (!value) return '-';
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

export function formatShortDate(value?: string | null) {
    if (!value) return '-';
    return new Date(value).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

export function formatPercent(value?: number | null) {
    if (value === null || value === undefined || Number.isNaN(value)) return '0%';
    return `${Math.round(value * 100)}%`;
}

export function getSenderLabel(email?: QualityReviewEmailSummary | null) {
    if (!email) return '-';
    return email.fromName || email.from || '-';
}

export function formatStatusLabel(value?: string | null, labels: Record<string, string> = {}, unknownLabel = '未知状态') {
    if (!value) return '-';
    return labels[value] || unknownLabel;
}

export function getQualityReviewTargetLabel(item: Pick<QualityReviewCase, 'targetEmailId' | 'targetTicketId'>) {
    if (item.targetTicketId) return `工单 #${item.targetTicketId}`;
    return `邮件 #${item.targetEmailId}`;
}

export function getQualityReviewTargetAriaLabel(item: Pick<QualityReviewCase, 'targetEmailId' | 'targetTicketId'>) {
    if (item.targetTicketId) return `工单 ${item.targetTicketId}`;
    return `邮件 ${item.targetEmailId}`;
}

export function stripHtml(value?: string | null) {
    if (!value) return '';
    return value
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/\n\s*\n\s*\n/g, '\n\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

export function getEmailBodyText(email?: QualityReviewEmailSummary | null) {
    if (!email) return '';
    const body = String(email.body || '').trim();
    if (body) return body;
    const htmlText = stripHtml(email.htmlBody);
    if (htmlText) return htmlText;
    return String(email.preview || '').trim();
}

export function getSnippet(email?: QualityReviewEmailSummary | null, maxLen = 120) {
    const text = getEmailBodyText(email).replace(/\s+/g, ' ').trim();
    if (!text) return '暂无内容';
    return text.length > maxLen ? `${text.slice(0, maxLen)}...` : text;
}

export function isLongEmailBody(email?: QualityReviewEmailSummary | null, threshold = 2200) {
    return getEmailBodyText(email).length > threshold;
}

export function toQualityReviewUserMessage(message?: string | null) {
    if (!message) return null;
    if (/caseIds is required/i.test(message)) return '请先勾选要操作的质检任务。';
    if (/emailIds or ticketIds is required/i.test(message)) return '请先选择要入队的候选邮件。';
    if (/category is required/i.test(message)) return '请先选择问题类型。';
    if (/reviewNotes is required for failed results/i.test(message)) return '不通过必须填写质检备注。';
    if (/reviewResult is required when completing a case/i.test(message)) return '已完成必须选择通过或不通过。';
    if (/Quality review case is claimed by another reviewer/i.test(message)) return '该质检任务已由其他质检人接单，当前账号不能保存。';
    if (/Quality review case is already claimed/i.test(message)) return '该质检任务已被其他质检人接单。';
    if (/Only active quality review cases can be claimed/i.test(message)) return '只有待质检或质检中的任务可以接单。';
    if (/Invalid claim-next filter/i.test(message)) return '当前筛选条件不支持一键领取，请清空状态或质检员筛选后再试。';
    if (/candidate count .* exceeds maximum/i.test(message)) return '候选邮件数量过多，请缩小日期、问题类型或处理人范围。';
    if (/date range must not exceed/i.test(message)) return '日期范围不能超过 31 天，请缩小筛选范围。';
    if (/receivedTo must be after receivedFrom/i.test(message)) return '结束日期不能早于开始日期。';
    if (/receivedFrom is required|receivedTo is required/i.test(message)) return '请先选择完整的开始和结束日期。';
    if (/must be a positive integer/i.test(message)) return '参数格式不正确，请刷新页面后重试。';
    if (/Invalid handlerGroup/i.test(message)) return '处理人分组无效，请重新选择。';
    if (/Invalid status/i.test(message)) return '质检状态无效，请重新选择。';
    if (/Invalid reviewResult/i.test(message)) return '质检结论无效，请重新选择。';
    return message;
}

export function buildEmailDetailUrl(email: QualityReviewEmailSummary) {
    const params = new URLSearchParams({ emailId: String(email.id) });
    if (email.accountId) params.set('accountId', String(email.accountId));
    return `/${params.toString() ? `?${params.toString()}` : ''}`;
}

export function openEmailInNewTab(email: QualityReviewEmailSummary) {
    if (!email?.id) return;
    window.open(buildEmailDetailUrl(email), '_blank', 'noopener,noreferrer');
}

export function getCurrentMonthRange() {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return {
        from: start.toISOString().slice(0, 10),
        to: now.toISOString().slice(0, 10),
    };
}
