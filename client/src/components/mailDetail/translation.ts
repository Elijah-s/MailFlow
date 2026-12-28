import { stripHtmlToText } from '../../utils/htmlText';
import type { TranslationSegment } from './types';
import type { TranslationJobPollResponse } from '../../api/translationJobs';

export function getTranslationJobStatusText(job: TranslationJobPollResponse): string {
    const status = String(job.status || '');
    if (status === 'queued') return '排队中...';
    if (status === 'running') return '翻译中...';
    if (status === 'retrying') {
        const attempts = Number.isFinite(Number(job.attempts)) ? Number(job.attempts) : 0;
        const maxAttempts = Number.isFinite(Number(job.maxAttempts)) ? Number(job.maxAttempts) : 0;
        const nextAttempt = maxAttempts > 0 ? Math.min(attempts + 1, maxAttempts) : attempts + 1;
        return maxAttempts > 0
            ? `上游超时，等待第 ${nextAttempt}/${maxAttempts} 次重试`
            : '上游超时，等待重试';
    }
    return '翻译中...';
}
export function buildTranslationSegments(payload: unknown, originalText: string): TranslationSegment[] {
    if (Array.isArray(payload)) {
        return payload
            .map(item => ({
                original: typeof item.original === 'string' ? item.original : '',
                translated: typeof item.translated === 'string' ? item.translated : ''
            }))
            .filter(item => item.original || item.translated);
    }

    if (typeof payload === 'string') {
        return [
            {
                original: originalText,
                translated: payload
            }
        ];
    }

    return [
        {
            original: originalText,
            translated: ''
        }
    ];
}

export function buildPreviewTranslationSegments(originalText: string): TranslationSegment[] {
    const paragraphs = originalText
        .replace(/\r\n/g, '\n')
        .split(/\n{2,}/)
        .map(item => item
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean)
            .join(' ')
            .trim())
        .filter(Boolean)
        .slice(0, 24);

    if (paragraphs.length === 0) {
        return [{ original: originalText, translated: '暂无可翻译内容' }];
    }

    return paragraphs.map(paragraph => ({
        original: paragraph,
        translated: translatePreviewText(paragraph),
    }));
}

export function translatePreviewText(text: string): string {
    const source = text.trim();
    if (!source) return '';
    const normalizedSource = source.replace(/^>+\s*/, '').trim();
    const lower = normalizedSource.toLowerCase();
    const exactDictionary: Record<string, string> = {
        'thank you': '谢谢。',
        'nancy': 'Nancy',
        'hi nancy,': '您好 Nancy，',
        'best regards,': '此致，',
        'the support team': '客服支持团队',
    };

    if (exactDictionary[lower]) return exactDictionary[lower];
    if (lower.includes("can't add my email")) return '回复：无法添加我的邮箱';
    if (lower.includes('i just tried linking my email') && lower.includes('email already in use')) {
        return '我刚刚尝试绑定我的邮箱，但系统仍然不允许绑定，一直提示“邮箱已被使用”。';
    }
    if (lower.includes('we checked the account associated with') && lower.includes('previously been deleted')) {
        return '我们检查了与该邮箱关联的账号，发现它此前已被删除。我们现在已经为您恢复。';
    }
    if (lower.includes('please try linking') || lower.includes('unable to bind it')) {
        return '请再次尝试绑定该邮箱。如果仍然无法绑定，请告诉我们，我们会继续协助您完成绑定。';
    }
    if (lower.includes('the email that the app created for me') || lower.includes('temporary account')) {
        return '应用为我创建的邮箱显示了这个信息（见附件）。在原账号被删除前，系统会提示该邮箱已被使用，我无法把它绑定到应用创建的临时账号。';
    }
    if (lower.includes('thank you for contacting us')) {
        return '感谢您联系我们。';
    }
    if (lower.includes('subscription status') && lower.includes('active monthly subscription')) {
        return '根据您提供的信息，我们检查了订阅状态，发现该邮箱下有一个有效的月度订阅。';
    }
    if (lower.includes('please try logging in with that email account')) {
        return '请尝试使用该邮箱账号登录。';
    }
    if (lower.includes('on thu') || lower.includes('on wed') || lower.includes('wrote:')) {
        return normalizedSource
            .replace(/^On/i, '在')
            .replace(/wrote:$/i, '写道：');
    }

    if (!/[a-z]/i.test(normalizedSource)) return normalizedSource;
    return normalizedSource;
}

export function stripHtml(value: string): string {
    return stripHtmlToText(value);
}
