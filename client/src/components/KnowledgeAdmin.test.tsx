// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeAdminError } from '../api/knowledgeAdmin';
import type { KnowledgeAdminApi, KnowledgeAdminDraft, KnowledgeAdminRevision } from '../api/knowledgeAdmin';
import { knowledgeQaApi } from '../api/knowledgeQa';
import { AuthorizationContext, type AuthorizationContextValue } from '../auth/authorizationContext';
import type { CurrentUser, PermissionKey } from '../auth/authorization';
import KnowledgeAdmin from './KnowledgeAdmin';

const keys: PermissionKey[] = ['knowledge:config:manage'];
const user: CurrentUser = { id: 1, username: 'fixture-admin', displayName: '管理员', role: 'superadmin', authorization: {
    state: 'ready', isRoot: true, group: null, position: null, effectivePermissionKeys: keys, sources: [], authorizationVersion: '1',
} };
function context(root = true, allowed = true): AuthorizationContextValue {
    return { user: { ...user, authorization: { ...user.authorization, isRoot: root } }, status: 'ready', authorizationVersion: '1',
        permissionKeys: new Set(allowed ? keys : []), hasPermission: key => allowed && keys.includes(key), refresh: async () => null };
}
const draft: KnowledgeAdminDraft = { id: '9007199254740993', knowledgeBaseId: 'beta', fileName: 'Beta-退款.md', source: 'instruction', instruction: '送 500 积分',
    status: 'draft', summary: '将年订阅挽留积分调整为 500。', candidates: [{ fileName: 'Beta-退款.md', score: .9 }, { fileName: 'Beta-订阅.md', score: .7 }],
    diff: [{ type: 'context', text: '## 年订阅挽留' }, { type: 'remove', text: '赠送 200 积分' }, { type: 'add', text: '赠送 500 积分' }, { type: 'skip', count: 18 }],
    warnings: [{ code: 'PROTECTED_REMOVED', message: '请核对授权说明是否保留。' }], verification: null, publishStage: null, error: null,
    createdAt: '2026-10-13T08:00:00Z', publishedAt: null,
};
const gapTopic = { id: '41', knowledgeBaseId: 'beta', title: '发票开具', sampleQuestions: ['能开发票吗', '发票抬头怎么写'], signalCount: 3,
    lastSeenAt: '2026-10-13T08:00:00Z', status: 'open' as const, suggestedFileName: null, resolvedRevisionId: null, resolvedAt: null,
    updatedBy: null, createdAt: '2026-10-13T08:00:00Z', updatedAt: '2026-10-13T08:00:00Z' };
function makeApi(): KnowledgeAdminApi {
    return {
        knowledgeBases: vi.fn(async () => [{ id: 'beta', name: 'Beta' }, { id: 'alpha', name: 'Alpha' }]),
        documents: vi.fn<KnowledgeAdminApi['documents']>(async baseId => baseId !== 'beta' ? [] : [
            { fileName: 'Beta-退款.md', knowledgeId: 'doc1', status: 'ready', updatedAt: draft.createdAt, readOnly: false },
            { fileName: '官网-价格.md', knowledgeId: 'doc2', status: 'ready', updatedAt: draft.createdAt, readOnly: true },
        ]),
        createDraft: vi.fn(async () => draft), createTopicDraft: vi.fn<KnowledgeAdminApi['createTopicDraft']>(async () => ({ ...draft, source: 'new_topic', fileName: '12-Beta-发票问题.md' })), createFileDraft: vi.fn<KnowledgeAdminApi['createFileDraft']>(async () => ({ ...draft, source: 'file' })), draft: vi.fn(async () => draft),
        publish: vi.fn<KnowledgeAdminApi['publish']>(async () => ({ ...draft, status: 'publishing', publishStage: 'uploading' })),
        discard: vi.fn<KnowledgeAdminApi['discard']>(async () => ({ ...draft, status: 'discarded' })), revisions: vi.fn(async () => []),
        documentContent: vi.fn<KnowledgeAdminApi['documentContent']>(async (_kb, fileName) => ({ fileName, markdown: '# Beta · 退款\n\n## 年订阅挽留\n\n**回复话术**：赠送 200 积分', readOnly: false, updatedAt: null })),
        rollback: vi.fn<KnowledgeAdminApi['rollback']>(async () => ({ ...draft, source: 'rollback' })),
        gaps: vi.fn<KnowledgeAdminApi['gaps']>(async () => ({ topics: [gapTopic], grouping: { status: 'idle', lastRunAt: null, error: null } })),
        regroupGaps: vi.fn<KnowledgeAdminApi['regroupGaps']>(async () => ({ status: 'running' })),
        gapAction: vi.fn<KnowledgeAdminApi['gapAction']>(async () => ({ ...gapTopic, status: 'ignored' })),
        linkGapRevision: vi.fn<KnowledgeAdminApi['linkGapRevision']>(async () => ({ ...gapTopic, status: 'resolved' })),
    };
}
function setup(auth = context(), api = makeApi()) {
    const configurationApi = { ...knowledgeQaApi, mailboxes: vi.fn(async () => []), knowledgeBases: vi.fn(async () => []), saveMailbox: vi.fn(async () => {}) };
    const rendered = render(<AuthorizationContext.Provider value={auth}><KnowledgeAdmin api={api} configurationApi={configurationApi} /></AuthorizationContext.Provider>);
    return { api, configurationApi, ...rendered };
}
async function chooseBase() {
    // Wait for the automatic initial selection before simulating the user's switch.
    await screen.findByRole('button', { name: 'Alpha', pressed: true });
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    await screen.findByRole('button', { name: 'Beta-退款' });
    expect(screen.getByRole('button', { name: 'Beta', pressed: true })).toBeTruthy();
}
async function generate() {
    await chooseBase();
    fireEvent.change(screen.getByRole('textbox', { name: '知识库更新指令' }), { target: { value: '送 500 积分' } });
    fireEvent.click(screen.getByRole('button', { name: '生成修改建议' }));
    await screen.findByRole('button', { name: '确认入库' });
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('KnowledgeAdmin', () => {
    it('renders the tabs and reuses binding configuration', async () => {
        const { configurationApi } = setup();
        expect(screen.getByRole('tab', { name: '更新助手' }).getAttribute('aria-selected')).toBe('true');
        fireEvent.click(screen.getByRole('tab', { name: '邮箱绑定' }));
        await waitFor(() => expect(configurationApi.mailboxes).toHaveBeenCalled());
        expect(await screen.findByText('还没有邮箱，请先在邮箱配置中添加。')).toBeTruthy();
    });
    it.each([[false, true], [true, false]])('does not expose the page or load APIs for root=%s/manage=%s', (root, manage) => {
        const { api } = setup(context(root, manage));
        expect(screen.getByRole('alert').textContent).toContain('没有权限');
        expect(api.knowledgeBases).not.toHaveBeenCalled();
    });
    it('requires a business line and shows warnings and add/remove/skip lines before explicit publish', async () => {
        const { api } = setup();
        expect((screen.getByRole('textbox', { name: '知识库更新指令' }) as HTMLTextAreaElement).disabled).toBe(true);
        await generate();
        expect(api.createDraft).toHaveBeenCalledWith({ knowledgeBaseId: 'beta', instruction: '送 500 积分' }, expect.any(AbortSignal));
        expect(screen.getByText('赠送 200 积分')).toBeTruthy(); expect(screen.getByText('赠送 500 积分')).toBeTruthy();
        expect(screen.getByText('… 省略 18 行')).toBeTruthy(); expect(screen.getByText('请核对授权说明是否保留。')).toBeTruthy();
        expect(api.publish).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Beta-订阅' }));
        await waitFor(() => expect(api.createDraft).toHaveBeenLastCalledWith({ knowledgeBaseId: 'beta', instruction: '送 500 积分', fileName: 'Beta-订阅.md' }, expect.any(AbortSignal)));
    });
    it('publishes only on confirmation, polls real progress, and surfaces failure without claiming success', async () => {
        const { api } = setup(); await generate();
        vi.useFakeTimers();
        vi.mocked(api.draft).mockResolvedValueOnce({ ...draft, status: 'publishing', publishStage: 'verifying' })
            .mockResolvedValueOnce({ ...draft, status: 'failed', publishStage: 'verifying', error: '新版本未通过检索验证，已保留原文档' });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: '确认入库' })));
        expect(api.publish).toHaveBeenCalledWith(draft.id, expect.any(AbortSignal));
        expect(screen.getByRole('list', { name: '入库进度' }).querySelector('[aria-current="step"]')?.textContent).toBe('上传');
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(screen.getByRole('list', { name: '入库进度' }).querySelector('[aria-current="step"]')?.textContent).toBe('验证');
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(screen.getByRole('alert').textContent).toContain('新版本未通过检索验证');
        expect(screen.queryByText(/已更新，验证通过/)).toBeNull();
        expect(screen.getByRole('button', { name: '重新生成' })).toBeTruthy();
    });
    it('keeps finalizing busy and renders verified counts only after published', async () => {
        const { api } = setup(); await generate(); vi.useFakeTimers();
        vi.mocked(api.draft).mockResolvedValueOnce({ ...draft, status: 'publishing', publishStage: 'finalizing' })
            .mockResolvedValueOnce({ ...draft, status: 'published', publishStage: 'completed', verification: [
                { question: '问题一', hitKnowledgeIds: ['new'], passed: true }, { question: '问题二', hitKnowledgeIds: ['new'], passed: true },
            ] });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: '确认入库' })));
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(screen.getByRole('list', { name: '入库进度' }).querySelector('[aria-current="step"]')?.textContent).toBe('完成');
        expect((screen.getByRole('button', { name: '生成修改建议' }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.queryByText(/已更新，验证通过/)).toBeNull();
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(screen.getByText('已更新，验证通过 2/2')).toBeTruthy();
    });
    it('shows polling failure and retries reading without resubmitting publish', async () => {
        const { api, unmount } = setup(); await generate(); vi.useFakeTimers();
        vi.mocked(api.draft).mockRejectedValueOnce(new Error('暂时无法读取进度')).mockResolvedValueOnce({ ...draft, status: 'publishing', publishStage: 'parsing' });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: '确认入库' })));
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(screen.getByRole('alert').textContent).toContain('暂时无法读取进度');
        await act(async () => fireEvent.click(screen.getByRole('button', { name: '重新读取' })));
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(screen.queryByRole('alert')).toBeNull(); expect(api.publish).toHaveBeenCalledTimes(1);
        expect(api.draft).toHaveBeenCalledTimes(2);
        unmount();
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(api.draft).toHaveBeenCalledTimes(2);
    });
    it('keeps official documents read-only, including history restoration', async () => {
        const { api } = setup(); await chooseBase();
        vi.mocked(api.revisions).mockResolvedValue([{ ...draft, canRollback: true, createdByName: '管理员', publishedByName: '管理员' }]);
        fireEvent.click(screen.getByRole('button', { name: '官网-价格 只读' }));
        expect((screen.getByRole('textbox', { name: '知识库更新指令' }) as HTMLTextAreaElement).disabled).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: '查看 官网-价格 更新历史' }));
        const history = screen.getByRole('complementary', { name: '文档详情' });
        await within(history).findByText('管理员');
        expect(within(history).queryByRole('button', { name: '恢复此版本' })).toBeNull();
        expect(api.createDraft).not.toHaveBeenCalled();
    });
    it('restores an eligible revision as a draft that still needs confirmation', async () => {
        const { api } = setup(); await chooseBase();
        const revision: KnowledgeAdminRevision = { ...draft, status: 'published', canRollback: true, createdByName: '审核员', publishedByName: '审核员' };
        vi.mocked(api.revisions).mockResolvedValue([revision, { ...revision, id: '2', canRollback: false, summary: '首次新建文档' }]);
        fireEvent.click(screen.getByRole('button', { name: '查看 Beta-退款 更新历史' }));
        fireEvent.click(await screen.findByRole('button', { name: '恢复此版本' }));
        await screen.findByRole('button', { name: '确认入库' });
        expect(api.rollback).toHaveBeenCalledWith(draft.id, expect.any(AbortSignal)); expect(api.publish).not.toHaveBeenCalled();
        expect(screen.queryByRole('complementary', { name: '文档详情' })).toBeNull();
    });
    it('accepts a file as a new topic and rejects unsupported files visibly', async () => {
        const { api, container } = setup(); await chooseBase();
        const input = container.querySelector('input[type="file"]') as HTMLInputElement;
        fireEvent.change(input, { target: { files: [new File(['bad'], 'policy.pdf')] } });
        expect(screen.getByRole('alert').textContent).toContain('.md / .docx');
        const file = new File(['# 新规则'], '新规则.md', { type: 'text/markdown' });
        fireEvent.change(input, { target: { files: [file] } });
        expect((screen.getByRole('textbox', { name: '新主题文件名' }) as HTMLInputElement).value).toBe('新规则.md');
        fireEvent.click(screen.getByRole('button', { name: '生成修改建议' }));
        await screen.findByRole('button', { name: '确认入库' });
        expect(api.createFileDraft).toHaveBeenCalledWith({ knowledgeBaseId: 'beta', newFileName: '新规则.md', file }, expect.any(AbortSignal));
        expect(api.publish).not.toHaveBeenCalled();
    });
    it('shows short business-line names sorted alphabetically and selects the first one', async () => {
        const api = makeApi();
        vi.mocked(api.knowledgeBases).mockResolvedValue([{ id: 'd', name: 'Delta 知识库' }, { id: 'c', name: 'Gamma 知识库' }, { id: 'b', name: 'Beta 知识库' }, { id: 'a', name: 'Alpha 知识库' }]);
        setup(context(), api);
        const group = await screen.findByLabelText('选择知识库');
        await waitFor(() => expect(within(group).getAllByRole('button').map(button => button.textContent)).toEqual(['Alpha', 'Beta', 'Delta', 'Gamma']));
        await waitFor(() => expect(within(group).getByRole('button', { name: 'Alpha' }).getAttribute('aria-pressed')).toBe('true'));
    });
    it('opens the document content when a document is clicked, and switches to its history', async () => {
        const { api } = setup(); await chooseBase();
        fireEvent.click(screen.getByRole('button', { name: 'Beta-退款' }));
        const panel = screen.getByRole('complementary', { name: '文档详情' });
        const article = await within(panel).findByRole('article', { name: '文档内容' });
        expect(article.querySelector('h2')?.textContent).toBe('年订阅挽留');
        expect(api.documentContent).toHaveBeenCalledWith('beta', 'Beta-退款.md', expect.any(AbortSignal));
        expect(screen.getByText('目标：Beta-退款')).toBeTruthy();
        fireEvent.click(within(panel).getByRole('tab', { name: '更新历史' }));
        await waitFor(() => expect(api.revisions).toHaveBeenCalled());
        fireEvent.click(within(panel).getByRole('button', { name: '关闭文档详情' }));
        expect(screen.queryByRole('complementary', { name: '文档详情' })).toBeNull();
    });
    it('accepts pasted screenshots and sends them with the instruction', async () => {
        const { api } = setup(); await chooseBase();
        const input = screen.getByRole('textbox', { name: '知识库更新指令' });
        const shot = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
        fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', getAsFile: () => shot }] } });
        await screen.findByRole('img', { name: '截图 1' });
        fireEvent.change(input, { target: { value: '把截图放到取消订阅步骤下面' } });
        fireEvent.click(screen.getByRole('button', { name: '生成修改建议' }));
        await screen.findByRole('button', { name: '确认入库' });
        const body = vi.mocked(api.createDraft).mock.calls[0][0];
        expect(body.instruction).toBe('把截图放到取消订阅步骤下面');
        expect(body.images).toHaveLength(1);
        expect(body.images?.[0]).toMatch(/^data:image\/png;base64,/);
        expect(screen.getByText('把截图放到取消订阅步骤下面（附 1 张截图）')).toBeTruthy();
        expect(screen.queryByRole('img', { name: '截图 1' })).toBeNull();
    });
    it('creates a new topic from one sentence with an optional name, still requiring confirmation', async () => {
        const { api } = setup(); await chooseBase();
        fireEvent.click(screen.getByRole('button', { name: '新建主题' }));
        fireEvent.change(screen.getByRole('textbox', { name: '新主题名称' }), { target: { value: '发票问题' } });
        fireEvent.change(screen.getByRole('textbox', { name: '知识库更新指令' }), { target: { value: '新增发票问题，回复可以开' } });
        fireEvent.click(screen.getByRole('button', { name: '生成新主题' }));
        await screen.findByRole('button', { name: '确认入库' });
        expect(api.createTopicDraft).toHaveBeenCalledWith({ knowledgeBaseId: 'beta', instruction: '新增发票问题，回复可以开', topicName: '发票问题' }, expect.any(AbortSignal));
        expect(api.createDraft).not.toHaveBeenCalled(); expect(api.publish).not.toHaveBeenCalled();
        expect(screen.getByText('新主题')).toBeTruthy();
    });
    it('offers to turn an unmatched edit into a new topic', async () => {
        const api = makeApi();
        vi.mocked(api.createDraft).mockRejectedValueOnce(new KnowledgeAdminError('没有找到要修改的文档', 422, 'TARGET_NOT_FOUND'));
        setup(context(), api); await chooseBase();
        fireEvent.change(screen.getByRole('textbox', { name: '知识库更新指令' }), { target: { value: '新增发票问题' } });
        fireEvent.click(screen.getByRole('button', { name: '生成修改建议' }));
        fireEvent.click(await screen.findByRole('button', { name: '改为新建主题' }));
        await screen.findByRole('button', { name: '确认入库' });
        expect(api.createTopicDraft).toHaveBeenCalledWith({ knowledgeBaseId: 'beta', instruction: '新增发票问题' }, expect.any(AbortSignal));
    });
    it('lists gap topics and fills one through a new-topic draft that is linked after publishing', async () => {
        const { api } = setup(); await chooseBase();
        fireEvent.click(screen.getByRole('tab', { name: '缺口清单' }));
        const list = await screen.findByRole('list', { name: '缺口主题' });
        expect(within(list).getByText('发票开具')).toBeTruthy();
        expect(within(list).getByText('3 次')).toBeTruthy();
        fireEvent.click(within(list).getByRole('button', { name: '去补充' }));
        expect(await screen.findByText('正在补充缺口：发票开具')).toBeTruthy();
        expect((screen.getByRole('textbox', { name: '新主题名称' }) as HTMLInputElement).value).toBe('发票开具');
        const input = screen.getByRole('textbox', { name: '知识库更新指令' }) as HTMLTextAreaElement;
        expect(input.value).toContain('客服常问：能开发票吗；发票抬头怎么写');
        fireEvent.change(input, { target: { value: input.value + '可以开，提供抬头和税号。' } });
        fireEvent.click(screen.getByRole('button', { name: '生成新主题' }));
        await screen.findByRole('button', { name: '确认入库' });
        expect(api.createTopicDraft).toHaveBeenCalledWith(expect.objectContaining({ knowledgeBaseId: 'beta', topicName: '发票开具' }), expect.any(AbortSignal));
        vi.useFakeTimers();
        vi.mocked(api.draft).mockResolvedValueOnce({ ...draft, source: 'new_topic', fileName: '12-Beta-发票问题.md', status: 'published', publishStage: 'completed', verification: [] });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: '确认入库' })));
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(api.linkGapRevision).toHaveBeenCalledWith('41', draft.id);
    });
    it('ignores a gap topic from the list', async () => {
        const { api } = setup(); await chooseBase();
        fireEvent.click(screen.getByRole('tab', { name: '缺口清单' }));
        const list = await screen.findByRole('list', { name: '缺口主题' });
        fireEvent.click(within(list).getByRole('button', { name: '忽略' }));
        await waitFor(() => expect(api.gapAction).toHaveBeenCalledWith('41', 'ignore'));
    });
    it('does not send while composing Chinese and resets the target on business-line changes', async () => {
        const { api } = setup(); await chooseBase();
        fireEvent.click(screen.getByRole('button', { name: 'Beta-退款' }));
        expect(screen.getByText('目标：Beta-退款')).toBeTruthy();
        const input = screen.getByRole('textbox', { name: '知识库更新指令' });
        fireEvent.change(input, { target: { value: '退款' } }); fireEvent.compositionStart(input); fireEvent.keyDown(input, { key: 'Enter' });
        expect(api.createDraft).not.toHaveBeenCalled(); fireEvent.compositionEnd(input);
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Alpha' })));
        expect(screen.getByRole('button', { name: 'Alpha', pressed: true })).toBeTruthy();
        expect(screen.queryByText(/目标：/)).toBeNull();
        expect((screen.getByRole('textbox', { name: '知识库更新指令' }) as HTMLTextAreaElement).value).toBe('');
    });
});
