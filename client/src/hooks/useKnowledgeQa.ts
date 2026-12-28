import { useCallback, useEffect, useRef, useState } from 'react';
import { knowledgeQaApi } from '../api/knowledgeQa';
import type { KnowledgeQaApi, KnowledgeQaAskBody, KnowledgeQaEvent, KnowledgeQaFeedback, KnowledgeQaMessage, KnowledgeQaReference, KnowledgeQaStage } from '../api/knowledgeQa';

export interface KnowledgeQaExchange {
    key: string;
    mode: 'analyze' | 'question';
    question: string;
    issues: string[];
    answer: string;
    references: KnowledgeQaReference[];
    noMatch: boolean;
    status: 'running' | 'completed' | 'failed';
    errorMessage: string | null;
    stage: KnowledgeQaStage | null;
    messageId: string | null;
    feedback: KnowledgeQaFeedback | null;
    feedbackReason: string | null;
    feedbackError?: string | null;
}

interface KnowledgeQaController {
    exchanges: KnowledgeQaExchange[];
    loading: boolean;
    historyError: string | null;
    running: boolean;
    analyze: () => void;
    ask: (question: string) => void;
    retry: () => void;
    stop: () => void;
    clear: () => Promise<void>;
    rate: (key: string, value: KnowledgeQaFeedback, reason?: string | null) => void;
}

const INTERRUPTED = '连接中断，请重试';
const fromMessage = (message: KnowledgeQaMessage): KnowledgeQaExchange => ({
    key: `m${message.id}`, mode: message.mode, question: message.question, issues: message.issues ?? [], answer: message.answer ?? '',
    references: message.references ?? [], noMatch: message.noMatch, status: message.status === 'failed' ? 'failed' : 'completed',
    errorMessage: message.errorMessage, stage: null, messageId: String(message.id),
    feedback: message.feedback ?? null, feedbackReason: message.feedbackReason ?? null,
});
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : '知识库暂时不可用，请稍后重试';

export function useKnowledgeQa({ emailId, enabled = true, api = knowledgeQaApi }: { emailId: number | null; enabled?: boolean; api?: KnowledgeQaApi }): KnowledgeQaController {
    const [state, setState] = useState<{ emailId: number | null; exchanges: KnowledgeQaExchange[]; loading: boolean; historyError: string | null }>(
        { emailId: null, exchanges: [], loading: false, historyError: null });
    const controller = useRef<AbortController | null>(null);
    const counter = useRef(0);
    const active = enabled ? emailId : null;

    useEffect(() => {
        controller.current?.abort();
        controller.current = null;
        if (active === null) { queueMicrotask(() => setState({ emailId: null, exchanges: [], loading: false, historyError: null })); return; }
        const request = new AbortController();
        queueMicrotask(() => setState({ emailId: active, exchanges: [], loading: true, historyError: null }));
        api.messages(active, request.signal).then(messages => {
            if (request.signal.aborted) return;
            setState(previous => previous.emailId === active ? { ...previous, loading: false, exchanges: messages.map(fromMessage) } : previous);
        }).catch(error => {
            if (request.signal.aborted) return;
            setState(previous => previous.emailId === active ? { ...previous, loading: false, historyError: errorText(error) } : previous);
        });
        return () => { request.abort(); controller.current?.abort(); controller.current = null; };
    }, [active, api]);

    const update = useCallback((key: string, change: (exchange: KnowledgeQaExchange) => KnowledgeQaExchange) => {
        setState(previous => ({ ...previous, exchanges: previous.exchanges.map(item => item.key === key ? change(item) : item) }));
    }, []);

    const run = useCallback((body: KnowledgeQaAskBody, dropKey?: string) => {
        if (active === null || controller.current) return;
        const request = new AbortController();
        controller.current = request;
        const key = `r${++counter.current}`;
        const fresh: KnowledgeQaExchange = { key, mode: body.mode, question: body.mode === 'analyze' ? '邮件分析' : body.question, issues: [], answer: '',
            references: [], noMatch: false, status: 'running', errorMessage: null, stage: null, messageId: null, feedback: null, feedbackReason: null };
        setState(previous => ({ ...previous, exchanges: [...previous.exchanges.filter(item => item.key !== dropKey), fresh] }));
        let finished = false;
        const handle = (event: KnowledgeQaEvent) => {
            if (request.signal.aborted) return;
            switch (event.type) {
                case 'status': update(key, item => ({ ...item, stage: event.stage })); break;
                case 'issues': update(key, item => ({ ...item, issues: event.issues })); break;
                case 'references': update(key, item => ({ ...item, references: event.references })); break;
                case 'delta': update(key, item => ({ ...item, answer: item.answer + event.text })); break;
                case 'reset': update(key, item => ({ ...item, answer: '' })); break;
                case 'done': finished = true; update(key, item => ({ ...item, status: 'completed', noMatch: event.noMatch, stage: null,
                    messageId: event.messageId == null ? null : String(event.messageId) })); break;
                case 'error': finished = true; update(key, item => ({ ...item, status: 'failed', errorMessage: event.message, stage: null })); break;
            }
        };
        api.ask(active, body, handle, request.signal).then(() => {
            if (!finished && !request.signal.aborted) update(key, item => ({ ...item, status: 'failed', errorMessage: INTERRUPTED, stage: null }));
        }).catch(error => {
            if (request.signal.aborted) return;
            update(key, item => ({ ...item, status: 'failed', errorMessage: errorText(error), stage: null }));
        }).finally(() => { if (controller.current === request) controller.current = null; });
    }, [active, api, update]);

    const analyze = useCallback(() => run({ mode: 'analyze' }), [run]);
    const ask = useCallback((question: string) => {
        const text = question.trim();
        if (text) run({ mode: 'question', question: text });
    }, [run]);
    const retry = useCallback(() => {
        const last = state.exchanges[state.exchanges.length - 1];
        if (!last || last.status !== 'failed') return;
        run(last.mode === 'analyze' ? { mode: 'analyze' } : { mode: 'question', question: last.question }, last.key);
    }, [run, state.exchanges]);
    const stop = useCallback(() => {
        const request = controller.current;
        if (!request) return;
        request.abort();
        controller.current = null;
        setState(previous => ({ ...previous, exchanges: previous.exchanges.map(item => item.status === 'running'
            ? { ...item, status: 'failed', errorMessage: '已停止', stage: null } : item) }));
    }, []);

    const clear = useCallback(async () => {
        if (active === null) return;
        await api.clearMessages(active);
        setState(previous => previous.emailId === active ? { ...previous, exchanges: [], historyError: null } : previous);
    }, [active, api]);

    const rate = useCallback((key: string, value: KnowledgeQaFeedback, reason: string | null = null) => {
        const target = state.exchanges.find(item => item.key === key);
        if (!target?.messageId) return;
        const previous = { feedback: target.feedback, feedbackReason: target.feedbackReason };
        update(key, item => ({ ...item, feedback: value, feedbackReason: value === 'down' ? reason : null, feedbackError: null }));
        api.feedback(target.messageId, value, reason).catch(error => update(key, item => ({ ...item, ...previous, feedbackError: errorText(error) })));
    }, [api, state.exchanges, update]);

    const current = state.emailId === active;
    return {
        exchanges: current ? state.exchanges : [], loading: active !== null && (!current || state.loading), historyError: current ? state.historyError : null,
        running: current && state.exchanges.some(item => item.status === 'running'), analyze, ask, retry, stop, clear, rate,
    };
}
