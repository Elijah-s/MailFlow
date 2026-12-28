// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    analyzeVisibleHtmlContent,
    escapeHtml,
    extractInertTextFromHtml,
    sanitizeAnalysisMarkdownHtml,
    sanitizeBasicMarkdownHtml,
    sanitizeKnowledgeDocHtml,
    sanitizeMailHtml,
} from './sanitizeHtml';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('sanitizeHtml utilities', () => {
    it('removes dangerous mail HTML tags and attributes', () => {
        const clean = sanitizeMailHtml(
            '<p onclick="alert(1)">Hi</p>'
            + '<iframe srcdoc="<script>x</script>"></iframe>'
            + '<style>body{}</style>'
            + '<form action="https://evil.test"><input name="pw"><button>Go</button><textarea></textarea><select></select></form>'
            + '<video poster="https://track.test/p.png"><source src="https://track.test/v.mp4"><track src="https://track.test/t.vtt"></video>'
            + '<audio src="https://track.test/a.mp3"></audio>'
            + '<table background="https://track.test/bg.png"><tr><td>Cell</td></tr></table>',
        );

        expect(clean).toContain('<p>Hi</p>');
        expect(clean).not.toContain('onclick');
        expect(clean).not.toContain('iframe');
        expect(clean).not.toContain('style');
        expect(clean).not.toContain('srcdoc');
        expect(clean).not.toContain('<form');
        expect(clean).not.toContain('<input');
        expect(clean).not.toContain('<button');
        expect(clean).not.toContain('<textarea');
        expect(clean).not.toContain('<select');
        expect(clean).not.toContain('<video');
        expect(clean).not.toContain('<audio');
        expect(clean).not.toContain('<source');
        expect(clean).not.toContain('<track');
        expect(clean).not.toContain('background=');
        expect(clean).not.toContain('poster=');
    });

    it('strips url(), image-set(), expression(), and @import from inline styles in mail HTML while keeping safe styles', () => {
        const clean = sanitizeMailHtml(
            '<div style="color: red; background-image: url(https://track.test/pixel.png); font-weight: bold">Hello</div>'
            + '<div style="background: image-set(url(https://track.test/1x.png) 1x)">ImgSet</div>'
            + '<div style="width: expression(alert(1))">Expr</div>'
            + '<div style="@import url(https://evil.test/a.css)">Import</div>',
        );

        expect(clean).toContain('color: red');
        expect(clean).toContain('font-weight: bold');
        expect(clean).not.toContain('track.test');
        expect(clean).not.toContain('image-set');
        expect(clean).not.toContain('expression');
        expect(clean).not.toContain('@import');
    });

    it('blocks data:image/svg+xml and non-raster data URIs while allowing raster base64 data images', () => {
        const svgPayload = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+';
        const pngPayload = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
        const htmlPayload = 'data:text/html,<script>alert(1)</script>';

        const mailClean = sanitizeMailHtml(
            `<img src="${svgPayload}"><img src="${pngPayload}"><a href="${htmlPayload}">bad</a>`,
        );
        expect(mailClean).not.toContain('svg+xml');
        expect(mailClean).not.toContain('text/html');
        expect(mailClean).toContain(pngPayload);

        const docClean = sanitizeKnowledgeDocHtml(
            `<img src="${svgPayload}"><img src="${pngPayload}"><p style="color:red">text</p>`,
        );
        expect(docClean).not.toContain('svg+xml');
        expect(docClean).toContain(pngPayload);
        expect(docClean).not.toContain('style=');
    });

    it('enforces target="_blank" and rel="noopener noreferrer" on external mail links', () => {
        const clean = sanitizeMailHtml('<a href="https://example.com/path">Docs</a><a href="mailto:hi@example.com">Mail</a>');
        const doc = new DOMParser().parseFromString(clean, 'text/html');
        const links = [...doc.querySelectorAll('a')];

        expect(links).toHaveLength(2);
        expect(links[0].getAttribute('target')).toBe('_blank');
        expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
        expect(links[1].getAttribute('target')).toBeNull();
    });

    it('keeps only basic markdown tags without attributes', () => {
        const clean = sanitizeBasicMarkdownHtml('<h2 class="x">Title</h2><a href="https://example.com">link</a><code onclick="x">c</code>');

        expect(clean).toContain('<h2>Title</h2>');
        expect(clean).toContain('<code>c</code>');
        expect(clean).not.toContain('<a');
        expect(clean).not.toContain('class=');
        expect(clean).not.toContain('onclick');
    });

    it('allows analysis markdown span classes but strips event handlers and style attributes', () => {
        const clean = sanitizeAnalysisMarkdownHtml('<span class="delta-up" style="background:url(https://track.test/x)" onclick="x">+1</span>');

        expect(clean).toContain('<span class="delta-up">+1</span>');
        expect(clean).not.toContain('onclick');
        expect(clean).not.toContain('style=');
        expect(clean).not.toContain('track.test');
    });

    it('extracts text inertly without creating live DOM elements or counting style/script blocks', () => {
        const createElement = vi.spyOn(document, 'createElement');
        const text = extractInertTextFromHtml(
            '<style>p { color: red; }</style><script>alert(1)</script><div>Visible text<img src="https://track.test/pixel.png" onerror="alert(1)"></div>',
        );

        expect(text.trim()).toBe('Visible text');
        expect(createElement).not.toHaveBeenCalled();
        expect(document.querySelector('img')).toBeNull();
    });

    it('overwrites sender-supplied link titles and strips descendant titles, rejects userinfo URLs, and preserves same-origin upload links without tokens', () => {
        const clean = sanitizeMailHtml(
            '<a href="https://evil.example/phish" title="https://safe.example"><span title="Safe Tooltip">Click</span></a>'
            + '<a href="https://user:pass@evil.example/login">Creds</a>'
            + '<a href="/api/uploads/123-doc.pdf?access_token=secret-jwt" title="fake">Doc</a>',
        );
        const doc = new DOMParser().parseFromString(clean, 'text/html');
        const links = [...doc.querySelectorAll('a')];

        expect(links).toHaveLength(3);
        expect(links[0].getAttribute('href')).toBe('https://evil.example/phish');
        expect(links[0].getAttribute('title')).toBe('https://evil.example/phish');
        expect(links[0].querySelector('span')?.getAttribute('title')).toBeNull();

        // Userinfo URL rejected
        expect(links[1].getAttribute('href')).toBeNull();

        // Managed upload link preserved without exposing access_token in tooltip
        expect(links[2].getAttribute('href')).toContain('/api/uploads/123-doc.pdf');
        expect(links[2].getAttribute('title')).toBe('123-doc.pdf');
        expect(links[2].getAttribute('title')).not.toContain('secret-jwt');
    });

    it('analyzeVisibleHtmlContent detects image-only emails and pending remote images while excluding tracking pixels and hidden ancestors', () => {
        const pngData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
        const imageOnly = analyzeVisibleHtmlContent(
            `<head><title>Notice</title></head><body><img src="${pngData}" width="400" height="300"></body>`,
        );
        expect(imageOnly).toEqual({ hasText: false, visibleImageCount: 1 });

        const pendingRemote = analyzeVisibleHtmlContent('<img data-remote-pending="" width="300" height="200">');
        expect(pendingRemote).toEqual({ hasText: false, visibleImageCount: 1 });

        const trackingAndHidden = analyzeVisibleHtmlContent(
            `<img src="${pngData}" width="1" height="1">`
            + `<div style="display:none"><img src="${pngData}" width="200" height="200">hidden display</div>`
            + `<div hidden>hidden preheader<img src="${pngData}" width="200" height="200"></div>`
            + `<span style="visibility:hidden">hidden vis</span>`
            + `<span style="opacity:0">hidden opacity</span>`
            + `<img src="">`,
        );
        expect(trackingAndHidden).toEqual({ hasText: false, visibleImageCount: 0 });
    });

    it('escapes HTML metacharacters safely', () => {
        expect(escapeHtml(`<script>"&'</script>`)).toBe('&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;');
    });
});
