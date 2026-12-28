// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { Email } from '../api/client';
import { generateForwardedContent, unwrapProxiedRemoteImages } from './forwardContent';

function makeEmail(overrides: Partial<Email> = {}): Email {
    return {
        id: 42,
        messageId: '<msg-42@example.com>',
        accountId: 1,
        folder: 'INBOX',
        from: 'attacker@example.com',
        fromName: 'Normal Sender',
        to: 'support@example.com',
        subject: 'Hello',
        body: 'Plain text body',
        preview: 'Plain text',
        receivedAt: '2026-10-01T10:00:00.000Z',
        isRead: true,
        hasAttachment: false,
        attachments: [],
        status: 'open',
        assignedTo: null,
        direction: 'incoming',
        ...overrides,
    };
}

describe('generateForwardedContent security', () => {
    it('HTML-escapes attacker markup in headers and plain text body', () => {
        const email = makeEmail({
            fromName: '<img src=x onerror=alert(1)>',
            from: 'bad"><script>alert(2)</script>@example.com',
            subject: '<b>Urgent</b><svg onload=alert(3)>',
            body: 'Hello <script>alert(4)</script> & <b>world</b>',
            htmlBody: undefined,
        });

        const html = generateForwardedContent(email);
        const doc = new DOMParser().parseFromString(html, 'text/html');

        expect(doc.querySelector('script, img, svg, b')).toBeNull();
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<img');
        expect(html).not.toContain('<svg');
        expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
        expect(html).toContain('&lt;script&gt;alert(4)&lt;/script&gt;');
    });

    it('sanitizes htmlBody and strips unproxied remote tracking images when no token is provided', () => {
        const email = makeEmail({
            htmlBody:
                '<p onclick="alert(1)">Body</p>'
                + '<script>evil()</script>'
                + '<img src="https://tracker.evil/open.gif" srcset="https://tracker.evil/2x.gif 2x">'
                + '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">'
                + '<div style="background-image:url(https://tracker.evil/bg.png); color: blue">Styled</div>',
        });

        const html = generateForwardedContent(email, null);

        expect(html).toContain('<p>Body</p>');
        expect(html).toContain('color: blue');
        expect(html).not.toContain('onclick');
        expect(html).not.toContain('<script');
        expect(html).not.toContain('https://tracker.evil');
        expect(html).not.toContain('svg+xml');
        expect(html).toContain('data-remote-pending');
    });

    it('proxies remote images when a scoped remote image token is provided', () => {
        const email = makeEmail({
            htmlBody: '<p>Hi</p><img src="https://cdn.example.com/photo.png">',
        });

        const html = generateForwardedContent(email, 'scoped-img-token');

        expect(html).toContain('/api/emails/42/remote-image?u=https%3A%2F%2Fcdn.example.com%2Fphoto.png&amp;access_token=scoped-img-token');
        expect(html).not.toContain('src="https://cdn.example.com');

        const outboundHtml = unwrapProxiedRemoteImages(html);
        expect(outboundHtml).toContain('src="https://cdn.example.com/photo.png"');
        expect(outboundHtml).not.toContain('access_token');
        expect(outboundHtml).not.toContain('/remote-image');
    });

    it('strips non-http targets when unwrapping proxied remote images', () => {
        const crafted = '<img src="/api/emails/42/remote-image?u=javascript%3Aalert(1)&amp;access_token=secret">';
        const outboundHtml = unwrapProxiedRemoteImages(crafted);
        expect(outboundHtml).not.toContain('access_token');
        expect(outboundHtml).not.toContain('javascript:');
        expect(outboundHtml).not.toContain('src=');
    });

    it('strips scoped access_token from internal uploads while preserving external /uploads/ query params', () => {
        const html =
            '<p><a href="/api/uploads/doc.pdf?access_token=tok1">Doc</a>'
            + '<a href="/uploads/legacy.png?access_token=tok2">Legacy</a>'
            + '<a href="https://cdn.example/uploads/file.pdf?download=1">External</a>'
            + '<img src="/api/uploads/img.png?access_token=tok3&amp;disposition=inline"></p>';
        const outboundHtml = unwrapProxiedRemoteImages(html);
        expect(outboundHtml).not.toContain('access_token');
        expect(outboundHtml).toContain('href="/api/uploads/doc.pdf"');
        expect(outboundHtml).toContain('href="/uploads/legacy.png"');
        expect(outboundHtml).toContain('href="https://cdn.example/uploads/file.pdf?download=1"');
        expect(outboundHtml).toContain('src="/api/uploads/img.png"');
    });
});
