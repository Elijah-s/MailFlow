// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { hasRemoteImages, proxyRemoteImages } from './remoteImages';

describe('remote email images', () => {
    const html = '<p>Hi</p><img src="https://t.example.com/open.gif?u=1&amp;e=2" srcset="https://t.example.com/2x.gif 2x"><img src="/api/uploads/a.png"><img src="data:image/png;base64,AAAA">';

    it('detects remote images only', () => {
        expect(hasRemoteImages(html)).toBe(true);
        expect(hasRemoteImages('<img src="/api/uploads/a.png">')).toBe(false);
        expect(hasRemoteImages('')).toBe(false);
    });

    it('routes remote images through the proxy and drops srcset', () => {
        const out = proxyRemoteImages(html, 42, 'tok en');
        expect(out).toContain('/api/emails/42/remote-image?u=https%3A%2F%2Ft.example.com%2Fopen.gif%3Fu%3D1%26e%3D2&amp;access_token=tok%20en');
        expect(out).not.toContain('srcset');
        expect(out).not.toContain('src="https://');
        expect(out).toContain('src="/api/uploads/a.png"');
        expect(out).toContain('src="data:image/png;base64,AAAA"');
    });

    it('holds remote images back until a token exists', () => {
        const out = proxyRemoteImages(html, 42, null);
        expect(out).not.toContain('t.example.com/open.gif');
        expect(out).toContain('data-remote-pending');
    });
});
