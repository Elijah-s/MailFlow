// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorizationContext } from '../auth/authorizationContext';
import type { AuthorizationContextValue } from '../auth/authorizationContext';
import type { KnowledgeQaApi } from '../api/knowledgeQa';
import KnowledgeConfiguration from './KnowledgeConfiguration';

afterEach(cleanup);
const context = (keys: string[]): AuthorizationContextValue => ({ user: null, status: 'ready', authorizationVersion: '1', permissionKeys: new Set(keys) as never,
    hasPermission: key => keys.includes(key), refresh: async () => null });
function setup(keys = ['knowledge:config:manage']) {
    const api = {
        mailboxes: vi.fn(async () => [{ accountId: 1, name: 'a@x.com', externalCode: 'ALPHA', knowledgeBaseIds: ['kb1'], enabled: true }]),
        knowledgeBases: vi.fn(async () => [{ id: 'kb1', name: '手册一' }, { id: 'kb2', name: '手册二' }]),
        saveMailbox: vi.fn(async () => {}),
    } as unknown as KnowledgeQaApi;
    render(<AuthorizationContext.Provider value={context(keys)}><KnowledgeConfiguration api={api} /></AuthorizationContext.Provider>);
    return api;
}

const chip = (name: string) => screen.findByRole('button', { name });
describe('KnowledgeConfiguration', () => {
    it('toggles a knowledge base chip and saves immediately', async () => {
        const api = setup();
        const second = await chip('手册二');
        expect(second.getAttribute('aria-pressed')).toBe('false');
        expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
        fireEvent.click(second);
        await waitFor(() => expect(api.saveMailbox).toHaveBeenCalledWith(1, { knowledgeBaseIds: ['kb1', 'kb2'], enabled: true }));
        expect((await chip('手册二')).getAttribute('aria-pressed')).toBe('true');
        expect(await screen.findByText('已保存')).toBeTruthy();
    });
    it('saves the enable switch immediately', async () => {
        const api = setup();
        const toggle = await screen.findByRole('switch', { name: 'a@x.com 启用' });
        expect(toggle.getAttribute('aria-checked')).toBe('true');
        fireEvent.click(toggle);
        await waitFor(() => expect(api.saveMailbox).toHaveBeenCalledWith(1, { knowledgeBaseIds: ['kb1'], enabled: false }));
        await waitFor(() => expect(screen.getByRole('switch', { name: 'a@x.com 启用' }).getAttribute('aria-checked')).toBe('false'));
        expect(screen.getByText('未启用')).toBeTruthy();
    });
    it('reverts and shows the error when saving fails', async () => {
        const api = setup();
        (api.saveMailbox as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('后端拒绝'));
        fireEvent.click(await chip('手册二'));
        expect((await screen.findByRole('alert')).textContent).toBe('后端拒绝');
        expect((await chip('手册二')).getAttribute('aria-pressed')).toBe('false');
        expect(screen.getByRole('switch', { name: 'a@x.com 启用' }).getAttribute('aria-checked')).toBe('true');
    });
    it('disables the mailbox when the last knowledge base is deselected', async () => {
        const api = setup();
        fireEvent.click(await chip('手册一'));
        await waitFor(() => expect(api.saveMailbox).toHaveBeenCalledWith(1, { knowledgeBaseIds: [], enabled: false }));
        await waitFor(() => {
            const toggle = screen.getByRole('switch', { name: 'a@x.com 启用' }) as HTMLButtonElement;
            expect(toggle.getAttribute('aria-checked')).toBe('false');
            expect(toggle.disabled).toBe(true);
        });
    });
    it('does not load without the manage permission', () => {
        const api = setup(['knowledge:chat:use']);
        expect(screen.getByRole('alert').textContent).toContain('没有权限');
        expect(api.mailboxes).not.toHaveBeenCalled();
    });
});
