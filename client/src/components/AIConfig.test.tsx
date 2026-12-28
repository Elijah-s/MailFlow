// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import AIConfig from './AIConfig';

const config = {
    providers: [{ id: 'light-provider', name: 'Light', type: 'custom', apiKey: '***', baseUrl: '***',
        models: ['light-model'], maxTokens: 8192, isActive: true }],
    targetLanguage: 'zh-CN',
    featureAssignment: {
        replySuggestion: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
        replySuggestionLight: { providerId: 'light-provider', model: 'light-model', fallbackProviderId: '', fallbackModel: '' },
    },
};

beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/ai-config')) return { ok: true, json: async () => config } as Response;
        return { ok: true, json: async () => ({ logs: [], stats: { total: 0 } }) } as Response;
    }));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe('AIConfig reply suggestion slots', () => {
    it('hides optional knowledge and reply suggestion slots when extensions are disabled', async () => {
        render(<AIConfig features={{ knowledgeEnabled: false, aiReplySuggestionsEnabled: false }} />);
        expect(await screen.findByText('翻译功能')).toBeTruthy();
        expect(screen.queryByText('知识库 AI')).toBeNull();
        expect(screen.queryByText('AI 建议回复')).toBeNull();
        expect(screen.queryByText('AI 建议回复 · 简单步骤')).toBeNull();
    });

    it('shows the light slot after the main suggestion slot with its descriptions when enabled', async () => {
        render(<AIConfig features={{ knowledgeEnabled: true, aiReplySuggestionsEnabled: true }} />);
        expect(await screen.findByText('AI 建议回复 · 简单步骤')).toBeTruthy();
        expect(screen.getByText('提炼问题、分类判断、比对时翻译客服回复；留空则沿用「AI 建议回复」的模型')).toBeTruthy();
        expect(screen.getByText('新来信后台起草建议回复（写草稿、比对打分）；单独设置，不沿用其他模型，留空则不生成')).toBeTruthy();
    });

    it('loads the saved light provider and model into its row when enabled', async () => {
        render(<AIConfig features={{ knowledgeEnabled: true, aiReplySuggestionsEnabled: true }} />);
        await waitFor(() => expect((screen.getByLabelText('AI 建议回复 · 简单步骤 服务商') as HTMLSelectElement).value)
            .toBe('light-provider'));
        expect((screen.getByLabelText('AI 建议回复 · 简单步骤 模型') as HTMLSelectElement).value).toBe('light-model');
    });
});
