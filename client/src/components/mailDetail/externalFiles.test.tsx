// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import {
    buildBilingualLinkContext,
    enhanceExternalFileLinks,
    prepareComparisonLinkPlan,
    renderVerifiedOriginalComparisonText,
    renderVerifiedTranslatedComparisonText,
    scanPlainTextUrlTokens,
} from './externalFiles';
import { parseSafeHref } from './urlSafety';

describe('bilingual hyperlink verification & safety', () => {
    it('scans https, angle-bracketed URLs, www.*, mailto, balanced parens, and strips trailing punctuation', () => {
        const text =
            'Check (https://en.wikipedia.org/wiki/Foo_(bar)), '
            + 'https://beta.example.com/s/abc。 '
            + 'www.beta.example.com/track/1, '
            + 'and support@beta.example.com!';
        const tokens = scanPlainTextUrlTokens(text);

        expect(tokens.map(t => t.href)).toEqual([
            'https://en.wikipedia.org/wiki/Foo_(bar)',
            'https://beta.example.com/s/abc',
            'https://www.beta.example.com/track/1',
            'mailto:support@beta.example.com',
        ]);
    });

    it('rejects userinfo credentials and unsafe schemes while preserving external /uploads/ URLs as http', () => {
        expect(parseSafeHref('https://user:pass@evil.example/a')).toBeNull();
        expect(parseSafeHref('javascript:alert(1)')).toBeNull();
        expect(parseSafeHref('data:text/html,hi')).toBeNull();

        const externalUploads = parseSafeHref('https://cdn.other.example/uploads/demo.pdf');
        expect(externalUploads?.kind).toBe('http');
        if (externalUploads?.kind === 'http') {
            expect(externalUploads.href).toBe('https://cdn.other.example/uploads/demo.pdf');
        }
    });

    it('gives HTML anchors precedence over URL-shaped anchor text and shows real-host mismatch badge', () => {
        const htmlBody = '<p>Please open <a href="https://evil.example/steal">https://safe.example/login</a> now.</p>';
        const ctx = buildBilingualLinkContext({ htmlBody });
        const plan = prepareComparisonLinkPlan([
            {
                original: 'Please open https://safe.example/login now.',
                translated: '请立即打开链接。',
            },
        ], ctx);

        expect(plan.rows[0].originalSpans).toHaveLength(1);
        expect(plan.rows[0].originalSpans[0].href).toBe('https://evil.example/steal');
        expect(plan.rows[0].originalSpans[0].hostMismatch).toBe(true);

        const { container } = render(
            <div>
                {renderVerifiedOriginalComparisonText(
                    'Please open https://safe.example/login now.',
                    plan.rows[0].originalSpans,
                    'row-0',
                )}
            </div>,
        );
        const anchors = container.querySelectorAll('a');
        expect(anchors).toHaveLength(1);
        expect(anchors[0].getAttribute('href')).toBe('https://evil.example/steal');
        expect(anchors[0].getAttribute('title')).toBe('https://evil.example/steal');
        expect(container.textContent).toContain('→ evil.example');
    });

    it('does NOT link plain text "Click here" in new reply to a quoted-history anchor with the same label', () => {
        const visibleHtmlBody = '<p>Customer wrote Click here in plain text.</p>';
        const htmlBody =
            `${visibleHtmlBody}`
            + '<blockquote><p>Old email: <a href="https://old.example/quoted">Click here</a> for old info.</p></blockquote>';
        const ctx = buildBilingualLinkContext({ htmlBody, visibleHtmlBody });
        const plan = prepareComparisonLinkPlan([
            {
                original: 'Customer wrote Click here in plain text.',
                translated: '客户在纯文本里写了点击这里。',
            },
            {
                original: 'Old email: Click here for old info.',
                translated: '旧邮件：点击这里查看旧信息。',
            },
        ], ctx);

        // Row 0 (new reply body) must NOT steal the quoted anchor!
        expect(plan.rows[0].scope).toBe('body');
        expect(plan.rows[0].originalSpans).toHaveLength(0);
        expect(plan.rows[0].translatedChips).toHaveLength(0);

        // Row 1 (quoted history) matches its exact context-verified quoted anchor
        expect(plan.rows[1].scope).toBe('quoted');
        expect(plan.rows[1].originalSpans).toHaveLength(1);
        expect(plan.rows[1].originalSpans[0].href).toBe('https://old.example/quoted');
        expect(plan.rows[1].translatedChips[0].inQuotedHistory).toBe(true);
    });

    it('preserves distinct URLs for duplicate-filename PDFs instead of overwriting', () => {
        const htmlBody =
            '<p>First: <a href="https://files.example/1/invoice.pdf">invoice.pdf</a></p>'
            + '<p>Second: <a href="https://files.example/2/invoice.pdf">invoice.pdf</a></p>';
        const ctx = buildBilingualLinkContext({ htmlBody });
        const plan = prepareComparisonLinkPlan([
            { original: 'First: invoice.pdf', translated: '第一份：invoice.pdf' },
            { original: 'Second: invoice.pdf', translated: '第二份：invoice.pdf' },
        ], ctx);

        expect(plan.rows[0].originalSpans[0].href).toBe('https://files.example/1/invoice.pdf');
        expect(plan.rows[1].originalSpans[0].href).toBe('https://files.example/2/invoice.pdf');
    });

    it('blocks AI-hallucinated URLs in BOTH columns and blocks cross-row quoted URL migration', () => {
        const visibleHtmlBody = '<p>Please refund my order today.</p>';
        const htmlBody =
            `${visibleHtmlBody}`
            + '<blockquote><p>Previous link: https://quoted.example/old</p></blockquote>';
        const ctx = buildBilingualLinkContext({ htmlBody, visibleHtmlBody });

        // Simulate AI sneaking quoted URL + hallucinated URL into row 0 (new reply)
        const plan = prepareComparisonLinkPlan([
            {
                original: 'Please refund my order today. https://quoted.example/old https://hallucinated.example/x',
                translated: '请今天退款 https://quoted.example/old https://hallucinated.example/x',
            },
        ], ctx);

        // Row 0 is body (or mixed if unanchored); neither URL may become clickable in translated!
        expect(plan.rows[0].translatedAllowedTargets.size).toBe(0);
        const { container } = render(
            <div>
                {renderVerifiedTranslatedComparisonText(
                    '请今天退款 https://quoted.example/old https://hallucinated.example/x',
                    plan.rows[0].translatedAllowedTargets,
                    plan.rows[0].translatedChips,
                    plan.rows[0].suppressTranslatedLinks,
                    't-0',
                )}
            </div>,
        );
        expect(container.querySelectorAll('a')).toHaveLength(0);
        // The real quoted URL is still surfaced safely in the grouped Original Links bar
        expect(plan.unmatchedQuotedLinks.some(l => l.href === 'https://quoted.example/old')).toBe(true);
    });

    it('suppresses ALL inline links in translated column when a single segment spans BOTH body and quoted history (mixed scope)', () => {
        const visibleHtmlBody = '<p>New reply link: https://body.example/new</p>';
        const htmlBody =
            `${visibleHtmlBody}`
            + '<blockquote><p>Old quoted link: https://quoted.example/old</p></blockquote>';
        const ctx = buildBilingualLinkContext({ htmlBody, visibleHtmlBody });

        // Single merged fallback segment crossing the boundary
        const plan = prepareComparisonLinkPlan([
            {
                original: 'New reply link: https://body.example/new\nOld quoted link: https://quoted.example/old',
                translated: '新回复链接：https://body.example/new\n旧引用链接：https://quoted.example/old',
            },
        ], ctx);

        expect(plan.rows[0].scope).toBe('mixed');
        expect(plan.rows[0].suppressTranslatedLinks).toBe(true);
        expect(plan.rows[0].translatedAllowedTargets.size).toBe(0);
        expect(plan.unmatchedBodyLinks.some(l => l.href === 'https://body.example/new')).toBe(true);
        expect(plan.unmatchedQuotedLinks.some(l => l.href === 'https://quoted.example/old')).toBe(true);
    });

    it('surfaces image-wrapped links in Original Links bar and sets filename + href tooltip on file cards', () => {
        const htmlBody = '<p><a href="https://promo.example/banner"><img src="https://promo.example/b.png"/></a></p>';
        const ctx = buildBilingualLinkContext({ htmlBody });
        const plan = prepareComparisonLinkPlan([{ original: 'Hello', translated: '你好' }], ctx);
        expect(plan.unmatchedBodyLinks).toHaveLength(1);
        expect(plan.unmatchedBodyLinks[0].isImageOnly).toBe(true);
        expect(plan.unmatchedBodyLinks[0].href).toBe('https://promo.example/banner');

        const enhanced = enhanceExternalFileLinks(
            '<a href="https://cdn.example/video.mp4" title="spoofed"><span title="inner">video.mp4</span></a>',
        );
        const doc = new DOMParser().parseFromString(enhanced, 'text/html');
        const link = doc.querySelector('a');
        expect(link?.getAttribute('title')).toBe('video.mp4 — https://cdn.example/video.mp4');
        expect(link?.querySelector('span')?.getAttribute('title')).toBeNull();
    });
});
