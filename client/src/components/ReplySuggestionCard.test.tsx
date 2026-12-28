// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReplySuggestion, ReplySuggestionsApi } from '../api/replySuggestions';
import { replySuggestionsApi } from '../api/replySuggestions';
import ReplySuggestionCard from './ReplySuggestionCard';

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});
const base: ReplySuggestion = {
    id: '7', emailId: 5, accountId: 1, status: 'ready', skipReason: null, relatedEmailIds: [5], mergedIntoId: null, mergedIntoEmailId: null,
    contactCount: 1, coverage: 'full', riskLevel: 'low', riskReason: null, confidence: 0.9, predictedCategory: 'copyright_commercial',
    chineseAnswer: '处理建议\n1. 确认订阅 [1]\n参考话术\n订阅用户可下载授权证书 [1]', caseDetail: null,
    customerDraft: 'Hola, con tu suscripción puedes descargar el certificado.',
    customerLanguage: 'es', intent: 'needs_reply', references: [{ n: 1, id: 'a', title: '09-ALPHA-版权与企业授权证书.md', excerpt: '…' }],
    outcome: null, rejectReason: null, insertedAt: null, error: null, notBefore: new Date().toISOString(), createdAt: '', updatedAt: '',
};
function setup(value: ReplySuggestion | null, props: Partial<Parameters<typeof ReplySuggestionCard>[0]> = {}) {
    const api = {
        forEmail: vi.fn(async () => value), insert: vi.fn(async () => ({ ...(value ?? base), insertedAt: 'now' })),
        reject: vi.fn(async () => ({ ...base, outcome: 'rejected' as const })),
        regenerate: vi.fn(async () => ({ ...base, status: 'pending' as const })),
        generate: vi.fn(async () => ({ ...base, status: 'pending' as const, notBefore: new Date().toISOString() })),
    } as unknown as ReplySuggestionsApi;
    const onInsert = vi.fn();
    const card = (callback = onInsert, beforeInsert = props.beforeInsert) => <ReplySuggestionCard emailId={5} api={api} onInsert={callback}
        categoryLabel={name => name === 'copyright_commercial' ? '（版权）商业授权' : name} {...props} beforeInsert={beforeInsert} />;
    const view = render(card());
    return {
        api,
        onInsert,
        unmount: view.unmount,
        updateOnInsert: (callback: typeof onInsert) => view.rerender(card(callback)),
        updateBeforeInsert: (callback: () => boolean) => view.rerender(card(onInsert, callback)),
    };
}

function deferInsert(api: ReplySuggestionsApi) {
    let resolve!: (value: ReplySuggestion) => void;
    const promise = new Promise<ReplySuggestion>(done => { resolve = done; });
    vi.mocked(api.insert).mockReturnValueOnce(promise);
    return async () => {
        await act(async () => { resolve({ ...base, insertedAt: 'now' }); });
    };
}

describe('ReplySuggestionCard', () => {
    it('shows a ready draft with badges and inserts it with the suggestion id', async () => {
        const { api, onInsert } = setup(base);
        expect(await screen.findByText(/con tu suscripción/)).toBeTruthy();
        expect(screen.getByText('完整覆盖')).toBeTruthy();
        expect(screen.getByText('（版权）商业授权')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /插入回复/ }));
        expect(api.insert).toHaveBeenCalledWith('7');
        expect(onInsert).not.toHaveBeenCalled();
        await waitFor(() => expect(onInsert).toHaveBeenCalledWith(base.customerDraft, '7', undefined));
    });
    it('shows a v2 knowledge Chinese draft with basis, notes and the polish hint', async () => {
        const { api, onInsert } = setup({ ...base, customerDraft: null, chineseAnswer: '请打开创作页面。',
            caseDetail: { version: 2, caseType: 'knowledge', mustCheck: [], conditionalReplies: [], replyZh: '请打开创作页面。',
                basis: ['知识库: 09-ALPHA-创作页面'], notes: '插入后按客户语言润色', caseIds: [5] } });
        expect(await screen.findByText('请打开创作页面。')).toBeTruthy();
        expect(screen.getByText('知识库: 09-ALPHA-创作页面')).toBeTruthy();
        expect(screen.getByText('插入后按客户语言润色')).toBeTruthy();
        expect(screen.getByText('插入后请点润色，生成客户语言的回复')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /插入回复/ }));
        expect(api.insert).toHaveBeenCalledWith('7');
        expect(onInsert).not.toHaveBeenCalled();
        await waitFor(() => expect(onInsert).toHaveBeenCalledWith('请打开创作页面。', '7', undefined));
    });
    it('shows a v2 account checklist and inserts the chosen branch with its index', async () => {
        const { api, onInsert } = setup({ ...base, customerDraft: null,
            caseDetail: { version: 2, caseType: 'account', replyZh: '', mustCheck: ['是否已订阅及套餐', '续费日期'],
                conditionalReplies: [{ if: '已订阅且在 7 天内', replyZh: '可以在账户中心申请退款。' }, { if: '信息不完整', replyZh: '请提供账户中心右上角的邮箱。' }],
                basis: [], notes: '先核对账户', caseIds: [5] } });
        expect(await screen.findByText('需核实')).toBeTruthy();
        expect(screen.getByText('是否已订阅及套餐')).toBeTruthy();
        expect(screen.getByText('已订阅且在 7 天内')).toBeTruthy();
        expect(screen.getByText('请提供账户中心右上角的邮箱。')).toBeTruthy();
        expect(screen.getByText('插入后请点润色，生成客户语言的回复')).toBeTruthy();
        const branchButtons = screen.getAllByRole('button', { name: '插入' });
        fireEvent.click(branchButtons[1]);
        expect(api.insert).toHaveBeenCalledWith('7', { branchIndex: 1 });
        expect(onInsert).not.toHaveBeenCalled();
        await waitFor(() => expect(onInsert).toHaveBeenCalledWith('请提供账户中心右上角的邮箱。', '7', 1));
    });
    it('shows a mixed draft with public reply + append/replace branches and inserts combined or public-only text', async () => {
        const mixedCase = {
            ...base,
            customerDraft: null,
            coverage: 'partial' as const,
            caseDetail: {
                version: 2,
                caseType: 'mixed' as const,
                replyZh: '您可以在账户设置中关闭自动续费。',
                mustCheck: ['退款处理状态'],
                conditionalReplies: [
                    { if: '退款仍在处理', replyZh: '您的退款目前仍在处理中。', mode: 'append' as const },
                    { if: '企业特批账号', replyZh: '请联系企业客服统一处理。', mode: 'replace' as const },
                ],
                basis: ['知识库: 02-订阅管理（关闭自动续费）'],
                notes: '已区分公共回复与核实项',
                caseIds: [],
                missingKnowledgeQuestions: ['是否支持 JSON 导出'],
            },
        };
        const { api, onInsert } = setup(mixedCase);
        expect(await screen.findByText('公共回复（可直接回答部分）')).toBeTruthy();
        expect(screen.getByText('您可以在账户设置中关闭自动续费。')).toBeTruthy();
        expect(screen.getByText('知识库未覆盖：是否支持 JSON 导出')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '组合插入' }));
        expect(api.insert).toHaveBeenCalledWith('7', { branchIndex: 0 });
        await waitFor(() => expect(onInsert).toHaveBeenCalledWith('您可以在账户设置中关闭自动续费。\n\n您的退款目前仍在处理中。', '7', 0));

        fireEvent.click(screen.getByRole('button', { name: '整封插入' }));
        expect(api.insert).toHaveBeenCalledWith('7', { branchIndex: 1 });
        await waitFor(() => expect(onInsert).toHaveBeenCalledWith('请联系企业客服统一处理。', '7', 1));

        fireEvent.click(screen.getByRole('button', { name: /仅插入公共回复/ }));
        expect(api.insert).toHaveBeenCalledWith('7');
        await waitFor(() => expect(onInsert).toHaveBeenCalledWith('您可以在账户设置中关闭自动续费。', '7', undefined));
    });
    it('shows mustCheck checklist without falsely reporting a knowledge gap when replyZh and branches are empty', async () => {
        setup({
            ...base,
            customerDraft: null,
            coverage: 'partial',
            caseDetail: {
                version: 2,
                caseType: 'account',
                replyZh: '',
                mustCheck: ['是否已订阅'],
                conditionalReplies: [],
                basis: [],
                notes: '请先查后台',
                caseIds: [],
            },
        });
        expect(await screen.findByText('是否已订阅')).toBeTruthy();
        expect(screen.queryByText(/知识库里没有找到能回答这封邮件的内容/)).toBeNull();
    });
    it('waits for registration, blocks synchronous double clicks, and disables actions until it finishes', async () => {
        const { api, onInsert } = setup(base);
        const completeInsert = deferInsert(api);
        const button = await screen.findByRole<HTMLButtonElement>('button', { name: '插入回复' });
        act(() => {
            button.click();
            button.click();
        });
        expect(api.insert).toHaveBeenCalledTimes(1);
        expect(onInsert).not.toHaveBeenCalled();
        expect(button.disabled).toBe(true);
        expect(screen.getByRole<HTMLButtonElement>('button', { name: '重新生成' }).disabled).toBe(true);
        expect(screen.getByRole<HTMLButtonElement>('button', { name: '不采用' }).disabled).toBe(true);

        await completeInsert();
        expect(onInsert).toHaveBeenCalledTimes(1);
        expect(onInsert).toHaveBeenCalledWith(base.customerDraft, '7', undefined);
        expect(button.disabled).toBe(false);
    });
    it.each([
        ['{"error":"这条建议已失效"}', '这条建议已失效'],
        ['{}', '未能插入建议，请重试'],
    ])('keeps the reply unchanged and shows the registration failure for %s', async (body, message) => {
        const { api, onInsert } = setup(base);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 409 })));
        vi.mocked(api.insert).mockImplementationOnce(replySuggestionsApi.insert);
        const button = await screen.findByRole<HTMLButtonElement>('button', { name: '插入回复' });
        fireEvent.click(button);
        expect((await screen.findByRole('alert')).textContent).toBe(message);
        expect(onInsert).not.toHaveBeenCalled();
        expect(button.disabled).toBe(false);
    });
    it('does not contact the API when another email already owns the reply draft', async () => {
        const { api, onInsert } = setup(base, { beforeInsert: () => false });
        fireEvent.click(await screen.findByRole('button', { name: '插入回复' }));
        expect(api.insert).not.toHaveBeenCalled();
        expect(onInsert).not.toHaveBeenCalled();
        expect(screen.getByText(/con tu suscripción/)).toBeTruthy();
        expect(screen.queryByText('已插入回复框，发送后会记录采用情况')).toBeNull();
    });
    it('checks the latest reply-draft state before contacting the API', async () => {
        const { api, updateBeforeInsert } = setup(base, { beforeInsert: () => true });
        updateBeforeInsert(() => false);
        fireEvent.click(await screen.findByRole('button', { name: '插入回复' }));
        expect(api.insert).not.toHaveBeenCalled();
    });
    it('does not report success when a reply-draft conflict appears during registration', async () => {
        const { api, updateOnInsert } = setup(base);
        const completeInsert = deferInsert(api);
        fireEvent.click(await screen.findByRole('button', { name: '插入回复' }));
        updateOnInsert(vi.fn(() => false));
        await completeInsert();
        expect(screen.getByText(/con tu suscripción/)).toBeTruthy();
        expect(screen.queryByText('已插入回复框，发送后会记录采用情况')).toBeNull();
    });
    it.each([
        ['{}', 200],
        ['{"id":"7","insertedAt":true}', 200],
        ['{"error":"Bad Gateway"}', 502],
    ])('rejects an unconfirmed insert response with a localized error (%s, %s)', async (body, status) => {
        const { api, onInsert } = setup(base);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
        vi.mocked(api.insert).mockImplementationOnce(replySuggestionsApi.insert);
        fireEvent.click(await screen.findByRole('button', { name: '插入回复' }));
        expect((await screen.findByRole('alert')).textContent).toBe('未能插入建议，请重试');
        expect(onInsert).not.toHaveBeenCalled();
    });
    it('ignores a successful response after emailId changes and the old card is removed', async () => {
        const api = {
            forEmail: vi.fn(async () => base), insert: vi.fn(async () => ({ ...base, insertedAt: 'now' })),
            reject: vi.fn(async () => ({ ...base, outcome: 'rejected' as const })),
            regenerate: vi.fn(async () => ({ ...base, status: 'pending' as const })),
            generate: vi.fn(async () => ({ ...base, status: 'pending' as const, notBefore: new Date().toISOString() })),
        } as unknown as ReplySuggestionsApi;
        const onInsert = vi.fn();
        const cardForEmail = (emailId: string) => emailId === String(base.emailId)
            ? <ReplySuggestionCard key={base.emailId} emailId={base.emailId} api={api} onInsert={onInsert}
                categoryLabel={name => name} />
            : null;
        const view = render(cardForEmail(String(base.emailId)));
        const completeInsert = deferInsert(api);
        fireEvent.click(await screen.findByRole('button', { name: '插入回复' }));
        expect(api.insert).toHaveBeenCalledTimes(1);
        view.rerender(cardForEmail('6'));
        await completeInsert();
        expect(onInsert).not.toHaveBeenCalled();
    });
    it('uses the latest callback if the reply box opens during registration', async () => {
        const { api, onInsert, updateOnInsert } = setup(base);
        const completeInsert = deferInsert(api);
        fireEvent.click(await screen.findByRole('button', { name: '插入回复' }));
        const latestOnInsert = vi.fn();
        updateOnInsert(latestOnInsert);
        await completeInsert();
        expect(onInsert).not.toHaveBeenCalled();
        expect(latestOnInsert).toHaveBeenCalledExactlyOnceWith(base.customerDraft, '7', undefined);
    });
    it('shows the v2 no-reply line with the reason and never offers to insert', async () => {
        setup({ ...base, customerDraft: null, intent: 'no_reply_needed', coverage: 'none',
            caseDetail: { version: 2, caseType: 'no_reply', replyZh: '', mustCheck: [], conditionalReplies: [], basis: [], notes: '客户只是感谢', caseIds: [5] } });
        expect(await screen.findByText('这封邮件不需要回复：客户只是感谢')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /插入回复/ })).toBeNull();
        expect(screen.queryByRole('button', { name: '插入' })).toBeNull();
    });
    it('records a rejection reason', async () => {
        const { api } = setup(base);
        fireEvent.click(await screen.findByRole('button', { name: /不采用/ }));
        fireEvent.click(screen.getByRole('button', { name: '不准确' }));
        await waitFor(() => expect(api.reject).toHaveBeenCalledWith('7', '不准确'));
        expect(await screen.findByText('已标记不采用')).toBeTruthy();
    });
    it('flags high risk and repeated contact', async () => {
        setup({ ...base, riskLevel: 'high', riskReason: 'repeated_unresolved', contactCount: 3, relatedEmailIds: [3, 4, 5] });
        expect(await screen.findByText('高风险，请人工判断')).toBeTruthy();
        expect(screen.getByText('第 3 次来信')).toBeTruthy();
        expect(screen.getByText('合并回复 3 封来信')).toBeTruthy();
    });
    it('sends merged cards to the latest email or a duplicate close', async () => {
        const onNavigateEmail = vi.fn(); const onCloseDuplicate = vi.fn();
        setup({ ...base, status: 'merged', mergedIntoId: '9', mergedIntoEmailId: 12, customerDraft: null }, { onNavigateEmail, onCloseDuplicate });
        fireEvent.click(await screen.findByRole('button', { name: /去最新来信/ }));
        expect(onNavigateEmail).toHaveBeenCalledWith(12);
        fireEvent.click(screen.getByRole('button', { name: /按重复邮件结案/ }));
        expect(onCloseDuplicate).toHaveBeenCalled();
    });
    it('offers a no-reply close and never offers to insert', async () => {
        const onCloseNoReply = vi.fn();
        setup({ ...base, intent: 'no_reply_needed', customerDraft: null }, { onCloseNoReply });
        fireEvent.click(await screen.findByRole('button', { name: '无需回复结案' }));
        expect(onCloseNoReply).toHaveBeenCalledWith('copyright_commercial');
        expect(screen.queryByRole('button', { name: /插入回复/ })).toBeNull();
    });
    it('shows on-demand generate button for hidden skips and triggers manual generation', async () => {
        const { api } = setup({ ...base, status: 'skipped', skipReason: 'spam' });
        await waitFor(() => expect(api.forEmail).toHaveBeenCalled());
        expect(await screen.findByText(/当前为按需生成模式/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '生成建议回复' }));
        await waitFor(() => expect(api.generate).toHaveBeenCalledWith(5));
        expect(await screen.findByText(/正在根据知识库准备建议回复/)).toBeTruthy();
    });
    it('shows the settle window for a pending row whose notBefore is in the future', async () => {
        setup({ ...base, status: 'pending', customerDraft: null, notBefore: new Date(Date.now() + 5.5 * 60 * 1000).toISOString() });
        expect(await screen.findByText('客户可能还会补充邮件，约 6 分钟后开始准备建议')).toBeTruthy();
    });
    it('stays hidden until asked for, reports readiness, and offers on-demand generation when empty', async () => {
        const onAvailability = vi.fn();
        setup(base, { visible: false, onAvailability });
        await waitFor(() => expect(onAvailability).toHaveBeenLastCalledWith('ready'));
        expect(screen.queryByRole('region', { name: 'AI 建议回复' })).toBeNull();
        cleanup();
        const onClose = vi.fn();
        setup(null, { onClose });
        expect(await screen.findByText(/当前为按需生成模式/)).toBeTruthy();
        expect(screen.getByRole('button', { name: '生成建议回复' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '关闭 AI 建议' }));
        expect(onClose).toHaveBeenCalled();
    });
});
