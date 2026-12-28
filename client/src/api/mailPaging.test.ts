// @vitest-environment jsdom
import { it, expect, vi, afterEach } from 'vitest';
import { mailApi } from './mail';
afterEach(() => vi.unstubAllGlobals());
it('keeps totals on continuations and accepts refreshed totals from old servers', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({results:[],count:300,unreadCount:40,nextCursor:'next'}))
        .mockResolvedValueOnce(Response.json({results:[],nextCursor:'last'}))
        .mockResolvedValueOnce(Response.json({results:[],count:301,nextCursor:null}));
    vi.stubGlobal('fetch',fetcher);
    const first=await mailApi.getEmailsPage();
    expect(fetcher.mock.calls[0][0]).not.toContain('includeCounts');
    const next=await mailApi.getEmailsPage({cursor:'next'},{previous:first});
    expect(fetcher.mock.calls[1][0]).toContain('includeCounts=0');
    expect(next).toMatchObject({count:300,unreadCount:40});
    expect((await mailApi.searchEmails({q:'fixture',cursor:'last'},{previous:next})).count).toBe(301);
    expect(fetcher.mock.calls[2][0]).toContain('includeCounts=0');
});
