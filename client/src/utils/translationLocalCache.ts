import type { TranslationSegment } from '../components/mailDetail/types';

const TRANSLATION_LOCAL_CACHE_VERSION = 2;
const TARGET_LANGUAGE_STORAGE_KEY = 'translation_target_language';

let lastKnownTargetLanguage: string | null = null;

export function setLastKnownTargetLanguage(targetLanguage: string | null | undefined): void {
    const normalized = typeof targetLanguage === 'string' ? targetLanguage.trim() : '';
    if (!normalized) return;
    lastKnownTargetLanguage = normalized;
    try {
        localStorage.setItem(TARGET_LANGUAGE_STORAGE_KEY, normalized);
    } catch {
        // ignore storage errors
    }
}

export function getLastKnownTargetLanguage(): string | null {
    if (lastKnownTargetLanguage) return lastKnownTargetLanguage;
    try {
        const stored = localStorage.getItem(TARGET_LANGUAGE_STORAGE_KEY);
        if (stored && stored.trim()) {
            lastKnownTargetLanguage = stored.trim();
            return lastKnownTargetLanguage;
        }
    } catch {
        // ignore storage errors
    }
    return null;
}

export function resetLastKnownTargetLanguageForTests(): void {
    lastKnownTargetLanguage = null;
}

interface TranslationCachePayload {
    cached?: boolean;
    translation?: unknown;
    sourceText?: string;
    subjectTranslation?: string | Array<{ translated?: string }>;
    targetLanguage?: string;
    sourceHash?: string | null;
}

export type TranslationCacheFetchResult =
    | { kind: 'ok'; payload: TranslationCachePayload }
    | { kind: 'http_error'; status: number }
    | { kind: 'network_error' }
    | { kind: 'aborted' };

interface StoredLocalTranslationCache {
    version: number;
    emailId: number;
    sourceIdentity: string;
    targetLanguage?: string | null;
    sourceHash?: string | null;
    segments: TranslationSegment[];
    translatedSubject?: string | null;
    timestamp: number;
}

interface StoredTranslationJob {
    version: number;
    jobId: number;
    emailId: number;
    type: 'body' | 'subject';
    sourceIdentity: string;
}

export function computeSourceIdentity(sourceText: string): string {
    const normalized = String(sourceText || '').trim();
    let hash = 0x811c9dc5;
    for (let i = 0; i < normalized.length; i += 1) {
        hash ^= normalized.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `v2:${normalized.length}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function isAbortLikeError(err: unknown): boolean {
    return err instanceof DOMException
        ? err.name === 'AbortError'
        : Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError');
}

export async function fetchTranslationCacheResult(
    emailId: string | number,
    token: string | null,
    signal?: AbortSignal,
): Promise<TranslationCacheFetchResult> {
    try {
        const response = await fetch(`/api/translate/cache/${encodeURIComponent(String(emailId))}`, {
            headers: token ? { Authorization: `Bearer ${token}` } : undefined,
            signal,
        });
        if (signal?.aborted) return { kind: 'aborted' };
        if (!response.ok) {
            return { kind: 'http_error', status: response.status };
        }
        const payload = (await response.json()) as TranslationCachePayload;
        if (signal?.aborted) return { kind: 'aborted' };
        return { kind: 'ok', payload };
    } catch (err) {
        if (signal?.aborted || isAbortLikeError(err)) {
            return { kind: 'aborted' };
        }
        return { kind: 'network_error' };
    }
}

function isValidTranslationSegmentArray(value: unknown): value is TranslationSegment[] {
    if (!Array.isArray(value) || value.length === 0) return false;
    let hasTranslated = false;
    for (const item of value) {
        if (!item || typeof item !== 'object') return false;
        const seg = item as Record<string, unknown>;
        if (typeof seg.original !== 'string' || typeof seg.translated !== 'string') return false;
        if (
            seg.translated.includes('[Translation Error:')
            || seg.translated.includes('Invalid JSON response')
        ) {
            return false;
        }
        if (seg.translated.trim().length > 0) hasTranslated = true;
    }
    return hasTranslated;
}

export function clearLocalTranslationCache(emailId: string | number): void {
    try {
        localStorage.removeItem(`translation_${emailId}`);
    } catch {
        // ignore storage errors
    }
}

export function readVerifiedLocalTranslationCache(options: {
    emailId: number;
    sourceIdentity: string;
    targetLanguage?: string | null;
    sourceHash?: string | null;
    maxAgeMs: number;
}): { segments: TranslationSegment[]; translatedSubject: string | null } | null {
    const cacheKey = `translation_${options.emailId}`;
    try {
        const raw = localStorage.getItem(cacheKey);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<StoredLocalTranslationCache>;

        if (
            parsed.version !== TRANSLATION_LOCAL_CACHE_VERSION
            || Number(parsed.emailId) !== options.emailId
            || !parsed.sourceIdentity
            || parsed.sourceIdentity !== options.sourceIdentity
            || !Number.isFinite(Number(parsed.timestamp))
            || Date.now() - Number(parsed.timestamp) >= options.maxAgeMs
        ) {
            localStorage.removeItem(cacheKey);
            return null;
        }

        // Strict targetLanguage enforcement: both expected and cached targetLanguage must be known and equal.
        const expectedLang = typeof options.targetLanguage === 'string' ? options.targetLanguage.trim() : '';
        const cachedLang = typeof parsed.targetLanguage === 'string' ? parsed.targetLanguage.trim() : '';
        if (!expectedLang || !cachedLang || cachedLang !== expectedLang) {
            if (cachedLang && expectedLang && cachedLang !== expectedLang) {
                localStorage.removeItem(cacheKey);
            }
            return null;
        }

        if (options.sourceHash && (!parsed.sourceHash || parsed.sourceHash !== options.sourceHash)) {
            localStorage.removeItem(cacheKey);
            return null;
        }

        if (!isValidTranslationSegmentArray(parsed.segments)) {
            localStorage.removeItem(cacheKey);
            return null;
        }

        return {
            segments: parsed.segments,
            translatedSubject: typeof parsed.translatedSubject === 'string' ? parsed.translatedSubject : null,
        };
    } catch {
        clearLocalTranslationCache(options.emailId);
        return null;
    }
}

export function writeLocalTranslationCache(entry: {
    emailId: number;
    sourceIdentity: string;
    targetLanguage?: string | null;
    sourceHash?: string | null;
    segments: TranslationSegment[];
    translatedSubject?: string | null;
}): void {
    if (!isValidTranslationSegmentArray(entry.segments)) return;
    try {
        const payload: StoredLocalTranslationCache = {
            version: TRANSLATION_LOCAL_CACHE_VERSION,
            emailId: entry.emailId,
            sourceIdentity: entry.sourceIdentity,
            targetLanguage: entry.targetLanguage || null,
            sourceHash: entry.sourceHash || null,
            segments: entry.segments,
            translatedSubject: typeof entry.translatedSubject === 'string' ? entry.translatedSubject : null,
            timestamp: Date.now(),
        };
        localStorage.setItem(`translation_${entry.emailId}`, JSON.stringify(payload));
    } catch {
        // ignore storage quota errors
    }
}

export function clearStoredTranslationJob(emailId: string | number): void {
    try {
        localStorage.removeItem(`translation_job_${emailId}`);
    } catch {
        // ignore storage errors
    }
}

export function readStoredTranslationJob(options: {
    emailId: number;
    type: 'body' | 'subject';
    sourceIdentity: string;
}): number | null {
    const storageKey = `translation_job_${options.emailId}`;
    try {
        const raw = localStorage.getItem(storageKey);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<StoredTranslationJob>;
        const jobId = Number.parseInt(String(parsed?.jobId ?? ''), 10);
        if (
            parsed?.version !== TRANSLATION_LOCAL_CACHE_VERSION
            || Number(parsed.emailId) !== options.emailId
            || parsed.type !== options.type
            || parsed.sourceIdentity !== options.sourceIdentity
            || !Number.isFinite(jobId)
            || jobId <= 0
        ) {
            localStorage.removeItem(storageKey);
            return null;
        }
        return jobId;
    } catch {
        clearStoredTranslationJob(options.emailId);
        return null;
    }
}

export function writeStoredTranslationJob(entry: {
    emailId: number;
    jobId: number;
    type: 'body' | 'subject';
    sourceIdentity: string;
}): void {
    try {
        const payload: StoredTranslationJob = {
            version: TRANSLATION_LOCAL_CACHE_VERSION,
            jobId: entry.jobId,
            emailId: entry.emailId,
            type: entry.type,
            sourceIdentity: entry.sourceIdentity,
        };
        localStorage.setItem(`translation_job_${entry.emailId}`, JSON.stringify(payload));
    } catch {
        // ignore storage errors
    }
}
