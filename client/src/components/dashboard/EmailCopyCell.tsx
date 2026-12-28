import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

export const EmailCopyCell = ({ rawFrom }: { rawFrom: string | undefined }) => {
    const [copied, setCopied] = useState(false);
    const email = rawFrom?.match(/<(.+)>/)?.[1] || rawFrom || '';
    const name = rawFrom?.split('<')[0]?.trim() || email || '-';

    const handleCopy = async (e: React.MouseEvent) => {
        e.stopPropagation();
        if (!email) return;

        try {
            // Try modern clipboard API first (requires HTTPS or localhost)
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(email);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
            } else {
                // Fallback for non-HTTPS environments (production HTTP)
                const textarea = document.createElement('textarea');
                textarea.value = email;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                const successful = document.execCommand('copy');
                document.body.removeChild(textarea);

                if (successful) {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                }
            }
        } catch (err) {
            console.error('Failed to copy email:', err);
        }
    };

    return (
        <div className="sender-cell-wrapper">
            <span className="sender-name" title={email}>{name}</span>
            {email && (
                <button
                    className={`sender-copy-btn ${copied ? 'copied' : ''}`}
                    onClick={handleCopy}
                    title={copied ? '已复制' : '复制邮箱地址'}
                >
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                </button>
            )}
        </div>
    );
};
