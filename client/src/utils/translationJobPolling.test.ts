// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { pollBodyTranslation } from './translationJobPolling';
const options = () => ({ emailId: 91, token: null, sourceIdentity: 'sample', force: true,
    signal: new AbortController().signal, isStale: () => false, timeoutMs: 120000 });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); localStorage.clear(); });
it('backs off during a long translation and resumes immediately on visibility', async () => {
    vi.useFakeTimers();
    let hidden = false;
    vi.spyOn(document,'hidden','get').mockImplementation(() => hidden);
    let ready = false;
    const read = vi.fn(async () => Response.json({jobId: 1, status: ready ? 'succeeded' : 'running', translation: ready ? 'hello' : null}));
    vi.stubGlobal('fetch',read);
    const pending = pollBodyTranslation(options());
    await vi.advanceTimersByTimeAsync(60000);
    expect(read.mock.calls.length).toBeLessThanOrEqual(26);
    expect(read.mock.calls.length).toBeGreaterThan(5);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    const before = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(read).toHaveBeenCalledTimes(before);
    ready = true; hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    expect((await pending)?.translation).toBe('hello');
});
it('recreates mismatched jobs once and never publishes another message', async () => {
    vi.spyOn(document,'hidden','get').mockReturnValue(false);
    const fetcher = vi.fn(async () => Response.json({jobId: 4, emailId: 2,status:'succeeded',translation:'wrong'}));
    vi.stubGlobal('fetch',fetcher);
    await expect(pollBodyTranslation(options())).rejects.toThrow('失效');
    expect(fetcher).toHaveBeenCalledTimes(4);
});
