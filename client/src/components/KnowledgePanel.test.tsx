// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Email } from '../api/client';
import type { KnowledgeQaApi, KnowledgeQaEvent } from '../api/knowledgeQa';
import { replyPartOf } from '../utils/knowledgeReply';
import KnowledgePanel from './KnowledgePanel';

afterEach(cleanup);
const email = { id: 5, subject: 'Refund', accountId: 1 } as Email;
function setup(events: KnowledgeQaEvent[] | Error, history: Awaited<ReturnType<KnowledgeQaApi['messages']>> = []) {
    const ask = vi.fn(async (_id: number | string, _body: unknown, onEvent: (event: KnowledgeQaEvent) => void) => {
        if (events instanceof Error) throw events;
        events.forEach(onEvent);
    });
    const feedback = vi.fn(async () => {});
    const api = { messages: vi.fn(async () => history), ask, feedback } as unknown as KnowledgeQaApi;
    const onInsert = vi.fn();
    render(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} onInsert={onInsert} />);
    return { ask, onInsert, feedback };
}

describe('KnowledgePanel', () => {
    it('records thumbs feedback with a reason on a completed answer', async () => {
        const { feedback } = setup([], [{ id: 9, mode: 'question', question: '能开发票吗', issues: null, answer: '处理建议\n1. 手册中没有相关说明', references: [],
            noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '2026-10-14T00:00:00Z', feedback: null, feedbackReason: null }]);
        fireEvent.click(await screen.findByRole('button', { name: '没帮助' }));
        expect(feedback).toHaveBeenLastCalledWith('9', 'down', null);
        fireEvent.click(screen.getByRole('button', { name: '手册没有' }));
        expect(feedback).toHaveBeenLastCalledWith('9', 'down', '手册没有');
        expect(screen.getByText('已记录，会汇总到知识库缺口清单')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '有帮助' }));
        expect(feedback).toHaveBeenLastCalledWith('9', 'up', null);
        await waitFor(() => expect(screen.queryByRole('group', { name: '没帮助的原因' })).toBeNull());
    });
    it('shows the empty state then streams an analysis with references and inserts the reply part', async () => {
        const { ask, onInsert } = setup([
            { type: 'status', stage: 'summarizing' }, { type: 'issues', issues: ['退款'] },
            { type: 'references', references: [{ n: 1, id: 'a', title: '退款手册', excerpt: '七天内可退', score: 1 }] },
            { type: 'delta', text: '处理建议\n1. 核对订单[1]\n参考话术\nDear customer, we will refund you.[1]' }, { type: 'done', messageId: 1, noMatch: false },
        ]);
        expect(await screen.findByText('向知识库提问')).toBeTruthy();
        expect(screen.getByRole('textbox', { name: '向知识库提问' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: '分析这封邮件' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /整封邮件分析/ }));
        await screen.findByText('客户的问题');
        expect(screen.getByText('退款')).toBeTruthy();
        expect(ask.mock.calls[0][1]).toEqual({ mode: 'analyze' });
        fireEvent.click(await screen.findByRole('button', { name: /参考资料 1 条/ }));
        fireEvent.click(screen.getByRole('button', { name: /退款手册/ }));
        expect(screen.getByText('七天内可退')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '插入回复' }));
        expect(onInsert).toHaveBeenCalledWith('Dear customer, we will refund you.');
    });
    it('focuses the question box in the empty state and sends a typed question', async () => {
        const { ask } = setup([{ type: 'done', messageId: 1, noMatch: true }]);
        const box = await screen.findByRole('textbox', { name: '向知识库提问' });
        expect(document.activeElement).toBe(box);
        expect(screen.getAllByRole('textbox')).toHaveLength(1);
        fireEvent.change(box, { target: { value: '年订阅怎么退款' } });
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        await waitFor(() => expect(ask).toHaveBeenCalled());
        expect(ask.mock.calls[0][1]).toEqual({ mode: 'question', question: '年订阅怎么退款' });
    });
    it('shows the no-match sentence', async () => {
        setup([{ type: 'done', messageId: 1, noMatch: true }]);
        fireEvent.click(await screen.findByRole('button', { name: /整封邮件分析/ }));
        expect(await screen.findByText('知识库里没有找到相关内容')).toBeTruthy();
    });
    it('shows one error sentence and retries', async () => {
        const { ask } = setup(new Error('知识库服务暂时不可用'));
        fireEvent.click(await screen.findByRole('button', { name: /整封邮件分析/ }));
        expect((await screen.findByRole('alert')).textContent).toContain('知识库服务暂时不可用');
        fireEvent.click(screen.getByRole('button', { name: '重试' }));
        await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    });
    it('sends a typed question and renders history', async () => {
        const { ask } = setup([{ type: 'done', messageId: 2, noMatch: true }], [{ id: 1, mode: 'question', question: '旧问题', issues: null, answer: '旧回答', references: [],
            noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '' }]);
        await screen.findByText('旧回答');
        expect(screen.queryByRole('button', { name: '重新分析这封邮件' })).toBeNull();
        expect(screen.getByRole('button', { name: /整封邮件分析/ })).toBeTruthy();
        const input = screen.getByPlaceholderText('继续追问');
        fireEvent.change(input, { target: { value: '年订阅怎么退款' } });
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        await waitFor(() => expect(ask).toHaveBeenCalled());
        expect(ask.mock.calls[0][1]).toEqual({ mode: 'question', question: '年订阅怎么退款' });
    });
});

describe('KnowledgePanel images', () => {
    const img = (n: number) => ({ kb: 'kb', ref: `resource://${String(n).repeat(22)}` });
    const row = (n: number, images: { kb: string; ref: string }[]) => ({ n, id: `r${n}`, title: `T${n}`, excerpt: 'x', images });
    const mount = () => {
        const fetchImage = vi.fn(async () => new Blob(['x'], { type: 'image/png' }));
        const api = { messages: vi.fn(async () => [{ id: 1, mode: 'question' as const, question: 'q', issues: null, answer: '见第二条[2]',
            references: [row(1, [img(1)]), row(2, [img(2), img(3)])], noMatch: false, status: 'completed' as const, errorMessage: null, userId: 1, createdAt: '' }]),
            ask: vi.fn(), fetchImage } as unknown as KnowledgeQaApi;
        render(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} />);
        return fetchImage;
    };
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    beforeEach(() => { URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn(); });
    afterEach(() => { URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke; });

    it('shows thumbnails only for cited references', async () => {
        const fetchImage = mount();
        expect(await screen.findAllByRole('button', { name: '查看截图' })).toHaveLength(2);
        expect(fetchImage.mock.calls.map(call => (call as unknown as string[])[1])).toEqual([img(2).ref, img(3).ref]);
        expect(screen.getByText('相关截图')).toBeTruthy();
    });
    it('opens the lightbox and closes it with Escape', async () => {
        mount();
        fireEvent.click((await screen.findAllByRole('button', { name: '查看截图' }))[0]);
        expect(screen.getByRole('dialog')).toBeTruthy();
        expect(screen.getByRole('button', { name: '下一张' })).toBeTruthy();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByRole('dialog')).toBeNull();
    });
});

describe('KnowledgePanel clear history', () => {
    const history = [{ id: 1, mode: 'question' as const, question: '旧问题', issues: null, answer: '旧回答', references: [],
        noMatch: false, status: 'completed' as const, errorMessage: null, userId: 1, createdAt: '' }];
    const mount = (messages: typeof history) => {
        const clearMessages = vi.fn(async () => {});
        const api = { messages: vi.fn(async () => messages), ask: vi.fn(), clearMessages } as unknown as KnowledgeQaApi;
        render(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} />);
        return clearMessages;
    };
    afterEach(() => vi.restoreAllMocks());

    it('hides the clear button without history', async () => {
        mount([]);
        await screen.findByText('向知识库提问');
        expect(screen.queryByRole('button', { name: '清空记录' })).toBeNull();
    });
    it('keeps history when the confirmation is cancelled', async () => {
        const clearMessages = mount(history);
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        await screen.findByText('旧回答');
        fireEvent.click(screen.getByRole('button', { name: '清空记录' }));
        expect(clearMessages).not.toHaveBeenCalled();
        expect(screen.getByText('旧回答')).toBeTruthy();
    });
    it('clears history after confirming and returns to the empty state', async () => {
        const clearMessages = mount(history);
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await screen.findByText('旧回答');
        fireEvent.click(screen.getByRole('button', { name: '清空记录' }));
        expect(await screen.findByText('向知识库提问')).toBeTruthy();
        expect(clearMessages).toHaveBeenCalledWith(5);
    });
    it('shows an error and keeps history when clearing fails', async () => {
        const clearMessages = mount(history);
        clearMessages.mockRejectedValueOnce(new Error('清空记录失败，请重试'));
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await screen.findByText('旧回答');
        fireEvent.click(screen.getByRole('button', { name: '清空记录' }));
        expect((await screen.findByRole('alert')).textContent).toContain('清空记录失败');
        expect(screen.getByText('旧回答')).toBeTruthy();
    });
});

describe('replyPartOf', () => {
    it('returns empty string without a reply section instead of falling back to the whole answer', () => {
        expect(replyPartOf('先核对[1]\n再退款')).toBe('');
    });

    it('disables inserting on pure internal answers while keeping copy available', async () => {
        const { onInsert } = setup([], [{
            id: 10, mode: 'question', question: '年订阅退款规则是什么', issues: null,
            answer: '处理建议\n1. 仅限 7 天内未消耗积分的订单[1]\n2. 如手册无参考话术请先人工核实',
            references: [{ n: 1, id: 'r1', title: '退款手册', excerpt: '7天内' }],
            noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
        }]);
        const insertBtn = await screen.findByRole('button', { name: '插入回复' }) as HTMLButtonElement;
        expect(insertBtn.disabled).toBe(true);
        expect(insertBtn.title).toBe('当前回答不含可直接发送的参考话术，请使用复制参考');
        fireEvent.click(insertBtn);
        expect(onInsert).not.toHaveBeenCalled();
        expect((screen.getByRole('button', { name: '复制' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('disables inserting for multiple reply sections, non-whitelisted heading parens and placeholder bodies', async () => {
        const { onInsert } = setup([], [
            {
                id: 11, mode: 'question', question: '多套话术', issues: null,
                answer: '处理建议\n1. 按客户态度回复\n挽留话术\n您好，可送积分。\n婉拒话术\n很抱歉，无法退款。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 12, mode: 'question', question: '内部讨论', issues: null,
                answer: '处理建议\n1. 内部评估\n参考话术（仅供内部讨论）\n这段不要直接发给客户。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 13, mode: 'question', question: '依据不足', issues: null,
                answer: '处理建议\n1. 手册未覆盖\n参考话术\n手册中没有相关说明',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
        ]);
        const buttons = await screen.findAllByRole('button', { name: '插入回复' }) as HTMLButtonElement[];
        expect(buttons).toHaveLength(3);
        expect(buttons[0].disabled).toBe(true);
        expect(buttons[0].title).toBe('当前回答包含多套参考话术，请手动复制需要的段落');
        expect(buttons[1].disabled).toBe(true);
        expect(buttons[1].title).toBe('当前回答不含可直接发送的参考话术，请使用复制参考');
        expect(buttons[2].disabled).toBe(true);
        expect(buttons[2].title).toBe('当前回答不含可直接发送的参考话术，请使用复制参考');
        buttons.forEach(btn => fireEvent.click(btn));
        expect(onInsert).not.toHaveBeenCalled();
    });

    it('renders variant heading citations, excludes trailing internal notes from .kp-reply and inserts only clean customer text', async () => {
        const { onInsert } = setup([], [{
            id: 14, mode: 'question', question: '怎么回复客户', issues: null,
            answer: '处理建议\n1. 先核对订单[1]\n首次回复话术 [1]：\n您好，我们已收到您的申请。[1]\n内部备注：发送前先核实后台状态',
            references: [{ n: 1, id: 'r1', title: '退款手册', excerpt: '7天内' }],
            noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
        }]);
        const insertBtn = await screen.findByRole('button', { name: '插入回复' }) as HTMLButtonElement;
        expect(insertBtn.disabled).toBe(false);
        const replyBox = document.querySelector('.kp-reply');
        expect(replyBox?.textContent).toContain('您好，我们已收到您的申请。');
        expect(replyBox?.textContent).not.toContain('内部备注');
        const heading = Array.from(document.querySelectorAll('.kp-heading')).find(el => el.textContent?.includes('首次回复话术'));
        expect(heading?.querySelector('.kp-cite')?.textContent).toBe('1');
        fireEvent.click(insertBtn);
        expect(onInsert).toHaveBeenCalledWith('您好，我们已收到您的申请。');
    });

    it('handles review regression edge cases in KnowledgePanel insert button and .kp-reply rendering', async () => {
        const { onInsert } = setup([], [
            {
                id: 21, mode: 'question', question: '带括号内部备注', issues: null,
                answer: '参考话术\n您好。\n内部备注（仅客服可见）\n请先核实后台。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 22, mode: 'question', question: '独占注行', issues: null,
                answer: '参考话术\n您好。\n注：\n先核实后台',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 23, mode: 'question', question: '括号内部前缀', issues: null,
                answer: '参考话术\n您好。\n【内部备注】请核实。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 24, mode: 'question', question: '客户操作步骤', issues: null,
                answer: '参考话术\n您好，请按以下步骤操作。\n操作步骤：\n1. 点击设置。\n2. 取消订阅。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 25, mode: 'question', question: '前置同行多套话术', issues: null,
                answer: '挽留话术：可以送积分。\n婉拒话术\n抱歉，不能退款。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 26, mode: 'question', question: '后置同行多套话术', issues: null,
                answer: '挽留话术\n可以送积分。\n处理建议\n核对\n婉拒话术：抱歉，不能退。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 27, mode: 'question', question: '段内非白名单第二话术', issues: null,
                answer: '参考话术\n您好。\n婉拒话术（待审核）\n很抱歉。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 28, mode: 'question', question: '括号第二话术', issues: null,
                answer: '参考话术\n您好。\n【婉拒话术】很抱歉，无法退款。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 29, mode: 'question', question: '混入人工核实', issues: null,
                answer: '参考话术\n您好。\n需人工核实后再回复。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 30, mode: 'question', question: '三行占位说明', issues: null,
                answer: '参考话术\n手册中没有相关说明\n需人工核实后再回复\n暂无对外话术',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 31, mode: 'question', question: '括号占位说明', issues: null,
                answer: '参考话术\n（手册中没有相关说明）',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
        ]);

        const buttons = await screen.findAllByRole('button', { name: '插入回复' }) as HTMLButtonElement[];
        expect(buttons).toHaveLength(11);

        // 21..24: insertable, with clean truncation or full customer 操作步骤 preserved
        for (const idx of [0, 1, 2, 3]) {
            expect(buttons[idx].disabled).toBe(false);
            fireEvent.click(buttons[idx]);
        }
        expect(onInsert.mock.calls.map(call => call[0])).toEqual([
            '您好。',
            '您好。',
            '您好。',
            '您好，请按以下步骤操作。\n操作步骤：\n1. 点击设置。\n2. 取消订阅。',
        ]);

        // 25..28: multiple/ambiguous replies disabled with multiple tooltip
        for (const idx of [4, 5, 6, 7]) {
            expect(buttons[idx].disabled).toBe(true);
            expect(buttons[idx].title).toBe('当前回答包含多套参考话术，请手动复制需要的段落');
            fireEvent.click(buttons[idx]);
        }

        // 29..31: mixed-in / multi-line / parenthesized insufficient-evidence replies disabled
        for (const idx of [8, 9, 10]) {
            expect(buttons[idx].disabled).toBe(true);
            expect(buttons[idx].title).toBe('当前回答不含可直接发送的参考话术，请使用复制参考');
            fireEvent.click(buttons[idx]);
        }
        expect(onInsert).toHaveBeenCalledTimes(4);
    });

    it('distinguishes customer troubleshooting steps from internal-audience steps and blocks list-prefixed insufficient evidence', async () => {
        const { onInsert } = setup([], [
            {
                id: 32, mode: 'question', question: '内部限定操作步骤', issues: null,
                answer: '参考话术\n您好。\n操作步骤（仅客服可见）\n1. 打开后台审批',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 33, mode: 'question', question: '客户排查步骤', issues: null,
                answer: '参考话术\n您好，请按以下排查步骤检查。\n排查步骤：\n1. 清除缓存\n2. 重新登录',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 34, mode: 'question', question: '编号依据不足', issues: null,
                answer: '参考话术\n1. 手册中没有相关说明',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 35, mode: 'question', question: '列表人工核实', issues: null,
                answer: '参考话术\n- 需人工核实后再回复',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 36, mode: 'question', question: '正文混入列表人工核实', issues: null,
                answer: '参考话术\n您好。\n- 需人工核实后再回复',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
        ]);

        const buttons = await screen.findAllByRole('button', { name: '插入回复' }) as HTMLButtonElement[];
        expect(buttons).toHaveLength(5);

        expect(buttons[0].disabled).toBe(false);
        expect(buttons[1].disabled).toBe(false);
        fireEvent.click(buttons[0]);
        fireEvent.click(buttons[1]);
        expect(onInsert.mock.calls.map(call => call[0])).toEqual([
            '您好。',
            '您好，请按以下排查步骤检查。\n排查步骤：\n1. 清除缓存\n2. 重新登录',
        ]);

        for (const idx of [2, 3, 4]) {
            expect(buttons[idx].disabled).toBe(true);
            expect(buttons[idx].title).toBe('当前回答不含可直接发送的参考话术，请使用复制参考');
            fireEvent.click(buttons[idx]);
        }
        expect(onInsert).toHaveBeenCalledTimes(2);
    });

    it('handles bracketed audience qualifiers, backend approval steps, and customer-only step annotations accurately', async () => {
        const { onInsert } = setup([], [
            {
                id: 37, mode: 'question', question: '括号外内部受众', issues: null,
                answer: '参考话术\n您好。\n【操作步骤】（仅客服可见）：先走后台审批',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 38, mode: 'question', question: '同行后台审批步骤', issues: null,
                answer: '参考话术\n您好。\n操作步骤：先走后台审批',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 39, mode: 'question', question: '首行后台审批步骤', issues: null,
                answer: '参考话术\n操作步骤：先走后台审批',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 40, mode: 'question', question: '无标注后台审批步骤', issues: null,
                answer: '参考话术\n您好。\n操作步骤\n1. 先走后台审批',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 41, mode: 'question', question: '仅供客户参考步骤', issues: null,
                answer: '参考话术\n您好。\n操作步骤（仅供客户参考）\n1. 点击设置\n2. 取消订阅',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 42, mode: 'question', question: '无冒号括号外内部受众', issues: null,
                answer: '参考话术\n您好。\n【排查步骤】（内部）查日志。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 43, mode: 'question', question: '多行后台操作与主管审批', issues: null,
                answer: '参考话术\n您好。\n操作步骤\n1. 先在后台查看退款记录\n2. 提交主管审批',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 44, mode: 'question', question: '对客转交技术团队进度回复', issues: null,
                answer: '参考话术\n您好，我们已将您的问题转交技术团队处理，有进展会第一时间通知您。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 45, mode: 'question', question: '同行内部转交指令', issues: null,
                answer: '参考话术\n您好。\n排查步骤：转交技术团队查日志。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
            {
                id: 46, mode: 'question', question: '多行内部转交指令', issues: null,
                answer: '参考话术\n您好，我们会尽快跟进。\n排查步骤：\n1. 转交技术团队查日志。\n2. 等技术反馈后再回复客户。',
                references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '',
            },
        ]);

        const buttons = await screen.findAllByRole('button', { name: '插入回复' }) as HTMLButtonElement[];
        expect(buttons).toHaveLength(10);

        for (const idx of [0, 1, 4, 5, 7, 8]) {
            expect(buttons[idx].disabled).toBe(false);
            fireEvent.click(buttons[idx]);
        }
        expect(onInsert.mock.calls.map(call => call[0])).toEqual([
            '您好。',
            '您好。',
            '您好。\n操作步骤（仅供客户参考）\n1. 点击设置\n2. 取消订阅',
            '您好。',
            '您好，我们已将您的问题转交技术团队处理，有进展会第一时间通知您。',
            '您好。',
        ]);

        for (const idx of [2, 3, 6, 9]) {
            expect(buttons[idx].disabled).toBe(true);
            expect(buttons[idx].title).toBe('当前回答不含可直接发送的参考话术，请使用复制参考');
            fireEvent.click(buttons[idx]);
        }
        expect(onInsert).toHaveBeenCalledTimes(6);
    });

    it('omits its own minimize and close buttons when embedded', () => {
        const api = { messages: vi.fn(async () => []), ask: vi.fn() } as unknown as KnowledgeQaApi;
        const { rerender } = render(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} onCollapse={() => {}} />);
        expect(screen.getByRole('button', { name: '关闭知识库' })).toBeTruthy();
        expect(screen.getByRole('button', { name: '收起知识库' })).toBeTruthy();
        rerender(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} onCollapse={() => {}} embedded />);
        expect(screen.queryByRole('button', { name: '关闭知识库' })).toBeNull();
        expect(screen.queryByRole('button', { name: '收起知识库' })).toBeNull();
        expect(screen.getByText('ALPHA')).toBeTruthy();
    });
    it('shows the layout toggle with the matching title and calls onToggle', async () => {
        const api = { messages: vi.fn(async () => []), ask: vi.fn() } as unknown as KnowledgeQaApi;
        const onToggle = vi.fn();
        const { rerender } = render(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} layout={{ mode: 'float', canDock: true, onToggle }} />);
        fireEvent.click(screen.getByRole('button', { name: '停靠到右侧' }));
        expect(onToggle).toHaveBeenCalledTimes(1);
        rerender(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} layout={{ mode: 'float', canDock: false, onToggle }} />);
        expect((screen.getByRole('button', { name: '屏幕宽度不足，无法停靠' }) as HTMLButtonElement).disabled).toBe(true);
        rerender(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} layout={{ mode: 'dock', canDock: true, onToggle }} />);
        fireEvent.click(screen.getByRole('button', { name: '改为浮窗' }));
        expect(onToggle).toHaveBeenCalledTimes(2);
        rerender(<KnowledgePanel email={email} businessLine="ALPHA" api={api} onClose={() => {}} embedded layout={{ mode: 'dock', canDock: true, onToggle }} />);
        expect(screen.queryByRole('button', { name: '改为浮窗' })).toBeNull();
    });
});
