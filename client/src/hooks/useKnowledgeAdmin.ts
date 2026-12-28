import { useCallback, useEffect, useRef, useState } from 'react';
import { knowledgeAdminApi } from '../api/knowledgeAdmin';
import { KnowledgeAdminError } from '../api/knowledgeAdmin';
import type { KnowledgeAdminApi, KnowledgeAdminDocument, KnowledgeAdminDraft, KnowledgeFileInput, KnowledgeInstructionInput, KnowledgeTopicInput } from '../api/knowledgeAdmin';
import type { KnowledgeBaseOption } from '../api/knowledgeQa';

type DraftRequest = { kind: 'instruction'; body: KnowledgeInstructionInput } | { kind: 'topic'; body: KnowledgeTopicInput } | { kind: 'file'; body: KnowledgeFileInput } | { kind: 'rollback'; id: string; fileName: string };
export interface KnowledgeAdminExchange {
    key: number; prompt: string; request: DraftRequest; draft: KnowledgeAdminDraft | null; error: string | null; errorCode: string | null; pending: boolean;
    /** Gap topic this draft fills; linked once the draft is published. */
    gapTopicId?: string;
}
interface UseKnowledgeAdminOptions { api?: KnowledgeAdminApi; enabled: boolean }
export interface KnowledgeAdminController {
    knowledgeBases: KnowledgeBaseOption[]; knowledgeBaseId: string; documents: KnowledgeAdminDocument[];
    loading: boolean; error: string | null; actionError: string | null; exchanges: KnowledgeAdminExchange[];
    busy: boolean; pollError: string | null; revisionVersion: number;
    selectKnowledgeBase: (id: string) => void; refresh: () => void; retryPolling: () => void;
    create: (body: KnowledgeInstructionInput, gapTopicId?: string) => void; createTopic: (body: KnowledgeTopicInput, gapTopicId?: string) => void; upload: (body: KnowledgeFileInput) => void;
    toNewTopic: (exchange: KnowledgeAdminExchange) => void;
    rollback: (id: string, fileName: string) => void; retry: (exchange: KnowledgeAdminExchange) => void;
    chooseCandidate: (exchange: KnowledgeAdminExchange, fileName: string) => void;
    publish: (id: string) => void; discard: (id: string) => void;
}
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : '知识库操作失败，请重试';

export function useKnowledgeAdmin({ api = knowledgeAdminApi, enabled }: UseKnowledgeAdminOptions): KnowledgeAdminController {
    const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseOption[]>([]);
    const [knowledgeBaseId, setKnowledgeBaseId] = useState('');
    const [documents, setDocuments] = useState<KnowledgeAdminDocument[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [exchanges, setExchanges] = useState<KnowledgeAdminExchange[]>([]);
    const [acting, setActing] = useState(false);
    const [pollError, setPollError] = useState<string | null>(null);
    const [refreshVersion, setRefreshVersion] = useState(0);
    const [pollVersion, setPollVersion] = useState(0);
    const [revisionVersion, setRevisionVersion] = useState(0);
    const controller = useRef<AbortController | null>(null);
    const counter = useRef(0);
    const exchangesRef = useRef(exchanges);
    useEffect(() => { exchangesRef.current = exchanges; }, [exchanges]);
    const publishing = exchanges.find(item => item.draft?.status === 'publishing')?.draft;
    const publishingId = publishing?.id;
    const busy = acting || exchanges.some(item => item.pending) || Boolean(publishing);

    useEffect(() => {
        if (!enabled) return;
        const request = new AbortController();
        queueMicrotask(() => { if (!request.signal.aborted) { setLoading(true); setError(null); } });
        Promise.all([api.knowledgeBases(request.signal), knowledgeBaseId ? api.documents(knowledgeBaseId, request.signal) : Promise.resolve([])])
            .then(([bases, items]) => { if (!request.signal.aborted) { setKnowledgeBases(bases); setDocuments(items); } })
            .catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); })
            .finally(() => { if (!request.signal.aborted) setLoading(false); });
        return () => request.abort();
    }, [api, enabled, knowledgeBaseId, refreshVersion]);

    useEffect(() => () => { controller.current?.abort(); controller.current = null; }, [api, enabled, knowledgeBaseId]);

    useEffect(() => {
        if (!enabled || !publishingId) return;
        const request = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
            try {
                const draft = await api.draft(publishingId, request.signal);
                if (request.signal.aborted) return;
                setPollError(null);
                setExchanges(items => items.map(item => item.draft?.id === draft.id ? { ...item, draft } : item));
                if (draft.status === 'published') {
                    const gapTopicId = exchangesRef.current.find(item => item.draft?.id === draft.id)?.gapTopicId;
                    if (gapTopicId) api.linkGapRevision(gapTopicId, draft.id).catch(() => { /* the gap stays open; the admin can resolve it manually */ });
                }
                if (draft.status === 'publishing') timer = setTimeout(() => void poll(), 2000);
                else { setRefreshVersion(value => value + 1); setRevisionVersion(value => value + 1); }
            } catch (failure) { if (!request.signal.aborted) setPollError(errorText(failure)); }
        };
        timer = setTimeout(() => void poll(), 2000);
        return () => { request.abort(); clearTimeout(timer); };
    }, [api, enabled, publishingId, pollVersion]); // The server owns progress; local timers only schedule reads.

    const run = useCallback((input: DraftRequest, replaceKey?: number, gapTopicId?: string) => {
        if (!enabled || !knowledgeBaseId || controller.current || publishing) return;
        const request = new AbortController();
        controller.current = request;
        const key = replaceKey ?? ++counter.current;
        const shots = (input.kind === 'instruction' || input.kind === 'topic') && input.body.images?.length ? `（附 ${input.body.images.length} 张截图）` : '';
        const prompt = input.kind === 'instruction' ? input.body.instruction + shots : input.kind === 'topic' ? `新建主题：${input.body.instruction}${shots}` : input.kind === 'file'
            ? `${input.body.newFileName ? '新建主题' : '替换文档'}：${input.body.newFileName || input.body.fileName}（${input.body.file.name}）`
            : `恢复文档：${input.fileName}`;
        const exchange: KnowledgeAdminExchange = { key, prompt, request: input, draft: null, error: null, errorCode: null, pending: true,
            ...(gapTopicId ? { gapTopicId } : {}) };
        setActionError(null);
        setExchanges(items => replaceKey === undefined ? [...items, exchange] : items.map(item => item.key === key ? exchange : item));
        const operation = input.kind === 'instruction' ? api.createDraft(input.body, request.signal)
            : input.kind === 'topic' ? api.createTopicDraft(input.body, request.signal)
            : input.kind === 'file' ? api.createFileDraft(input.body, request.signal) : api.rollback(input.id, request.signal);
        operation.then(draft => {
            if (!request.signal.aborted) setExchanges(items => items.map(item => item.key === key ? { ...item, draft, pending: false } : item));
        }).catch(failure => {
            const errorCode = failure instanceof KnowledgeAdminError ? failure.code : null;
            if (!request.signal.aborted) setExchanges(items => items.map(item => item.key === key ? { ...item, error: errorText(failure), errorCode, pending: false } : item));
        }).finally(() => { if (controller.current === request) controller.current = null; });
    }, [api, enabled, knowledgeBaseId, publishing]);

    const mutate = useCallback((id: string, action: 'publish' | 'discard') => {
        if (!enabled || controller.current || publishing) return;
        const request = new AbortController();
        controller.current = request;
        setActing(true); setActionError(null); setPollError(null);
        api[action](id, request.signal).then(draft => {
            if (request.signal.aborted) return;
            setExchanges(items => items.map(item => item.draft?.id === id ? { ...item, draft } : item));
            setRevisionVersion(value => value + 1);
        }).catch(failure => { if (!request.signal.aborted) setActionError(errorText(failure)); })
            .finally(() => { if (controller.current === request) { controller.current = null; setActing(false); } });
    }, [api, enabled, publishing]);

    return {
        knowledgeBases, knowledgeBaseId, documents, loading, error, actionError, exchanges, busy, pollError, revisionVersion,
        selectKnowledgeBase: id => {
            if (busy) return;
            controller.current?.abort(); controller.current = null;
            setKnowledgeBaseId(id); setDocuments([]); setExchanges([]); setError(null); setActionError(null); setPollError(null);
        },
        refresh: () => setRefreshVersion(value => value + 1), retryPolling: () => setPollVersion(value => value + 1),
        create: (body, gapTopicId) => run({ kind: 'instruction', body }, undefined, gapTopicId), createTopic: (body, gapTopicId) => run({ kind: 'topic', body }, undefined, gapTopicId), upload: body => run({ kind: 'file', body }),
        toNewTopic: exchange => {
            if (exchange.request.kind === 'instruction') {
                const { knowledgeBaseId, instruction, images } = exchange.request.body;
                run({ kind: 'topic', body: { knowledgeBaseId, instruction, ...(images?.length ? { images } : {}) } }, exchange.key, exchange.gapTopicId);
            }
        },
        rollback: (id, fileName) => run({ kind: 'rollback', id, fileName }), retry: exchange => run(exchange.request, exchange.key, exchange.gapTopicId),
        chooseCandidate: (exchange, fileName) => {
            if (exchange.request.kind === 'instruction') run({ kind: 'instruction', body: { ...exchange.request.body, fileName } }, exchange.key, exchange.gapTopicId);
        },
        publish: id => mutate(id, 'publish'), discard: id => mutate(id, 'discard'),
    };
}
