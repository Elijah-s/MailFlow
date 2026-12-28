import type { TranslationJobPollResponse } from '../api/translationJobs';
import { clearLocalTranslationCache, clearStoredTranslationJob, readStoredTranslationJob,
    setLastKnownTargetLanguage, writeStoredTranslationJob } from './translationLocalCache';

interface Options {
    emailId: number; sourceIdentity: string; token: string | null; force: boolean;
    signal: AbortSignal; timeoutMs: number; isStale: () => boolean;
    onProgress?: (job: TranslationJobPollResponse) => void;
}

function wait(ms: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
        function done() {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            document.removeEventListener('visibilitychange', done);
            resolve();
        }
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
        document.addEventListener('visibilitychange', done, { once: true });
        if (signal.aborted) done();
    });
}

export async function pollBodyTranslation({ emailId, sourceIdentity, token, force, signal, timeoutMs, isStale, onProgress }: Options) {
    const identity = { emailId, sourceIdentity, type: 'body' as const };
    const headers = { Authorization: 'Bearer ' + token };
    const endpoint = '/api/translate/jobs';
    const active = () => !signal.aborted && !isStale();
    const read = async (suffix: string) => {
        const response = await fetch(endpoint + suffix, { headers, signal, cache: 'no-store' });
        if (response.status === 404) return null;
        if (!response.ok) {
            if (active() && response.status >= 400 && response.status < 500) {
                clearStoredTranslationJob(emailId);
                clearLocalTranslationCache(emailId);
            }
            throw new Error((await response.json().catch(() => ({}))).error || '获取翻译任务失败');
        }
        return await response.json() as TranslationJobPollResponse;
    };
    let id = force ? null : readStoredTranslationJob(identity);
    if (force) clearStoredTranslationJob(emailId);
    else if (!id) id = Number((await read('/by-email/' + emailId + '?type=body&t=' + Date.now()))?.jobId);
    let retried = false;
    const start = Date.now();
    while (active()) {
        const elapsed = Date.now() - start;
        if (elapsed >= timeoutMs) throw new Error('翻译耗时较长，后台任务可能仍在继续，请稍后重试');
        if (document.hidden) { await wait(timeoutMs - elapsed, signal); continue; }
        if (!id || !Number.isSafeInteger(id) || id < 1) {
            const response = await fetch(endpoint, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
                body: JSON.stringify({ emailId, force, type: 'body' }), signal });
            const data = await response.json().catch(() => ({}));
            if (!active()) return null;
            id = Number(data.jobId);
            if (!response.ok || !Number.isSafeInteger(id) || id < 1) throw new Error(data.error || '翻译任务创建失败');
        }
        writeStoredTranslationJob({ ...identity, jobId: id });
        const job = await read('/' + id + '?t=' + Date.now());
        if (!active()) return null;
        if (!job || job.status === 'stale' || (job.type != null && job.type !== 'body') || (job.emailId != null && Number(job.emailId) !== emailId)) {
            clearStoredTranslationJob(emailId);
            if (job) { clearLocalTranslationCache(emailId); force = true; }
            if (retried) throw new Error('翻译任务已失效，请重新翻译');
            retried = true;
            id = null;
            continue;
        }
        if (job.targetLanguage) setLastKnownTargetLanguage(job.targetLanguage);
        if (['succeeded','completed','failed','error'].includes(job.status || '')) {
            clearStoredTranslationJob(emailId);
            if (!job.translation || job.status === 'failed' || job.status === 'error') throw new Error(job.error || '翻译任务失败');
            return job;
        }
        onProgress?.(job);
        const interval = elapsed < 5000 ? 1000 : elapsed < 15000 ? 2000 : elapsed < 30000 ? 4000 : 6000;
        const delay = job.status === 'retrying' && job.nextRunAt ? Date.parse(job.nextRunAt) - Date.now() : 0;
        await wait(Math.min(timeoutMs - elapsed, Math.max(interval, Math.min(15000, delay || 0))), signal);
    }
    return null;
}
