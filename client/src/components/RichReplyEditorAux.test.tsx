// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import RichReplyEditor from './RichReplyEditor';
import type { Email } from '../api/client';

const editor = {
    getHTML: () => '<p></p>',
    getText: () => '',
    isActive: () => false,
    chain: () => ({ focus() { return this; }, run() { return true; } }),
};

vi.mock('@tiptap/react', () => ({ useEditor: () => editor, EditorContent: () => <div /> }));
vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-image', () => ({ default: {} }));
vi.mock('@tiptap/extension-placeholder', () => ({ default: { configure: () => ({}) } }));
vi.mock('./ReplyFaqSidebar', () => ({ default: () => <div>faq-sidebar</div> }));

function PanelProbe({ embedded }: { embedded?: boolean }) { return <div data-testid="kp-probe">{embedded ? 'embedded' : 'standalone'}</div>; }

const email = { id: 7, accountId: 1, from: 'a@b.com', subject: 'Hi', attachments: [] } as unknown as Email;

function setup(props: { canUseReplyFaq?: boolean; canUseKnowledge?: boolean; knowledgePanel?: boolean } = {}) {
    const onOpenKnowledge = vi.fn();
    render(<RichReplyEditor email={email} canUseAiAssist canUseReplyFaq={props.canUseReplyFaq ?? true} canManageReplyFaq={false}
        canUseKnowledge={props.canUseKnowledge ?? true} onOpenKnowledge={onOpenKnowledge}
        knowledgePanel={props.knowledgePanel ? <PanelProbe /> : undefined} onClose={vi.fn()} onSent={vi.fn()} />);
    return { onOpenKnowledge };
}

afterEach(cleanup);

describe('RichReplyEditor auxiliary panel', () => {
    it('has no floating tab bar or target line, only toolbar toggles', () => {
        setup();
        expect(document.querySelector('.reply-aux-tabs')).toBeNull();
        expect(document.querySelector('.reply-aux-target')).toBeNull();
        expect(screen.getByTitle('FAQ').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTitle('知识库').getAttribute('aria-pressed')).toBe('false');
    });

    it('toolbar toggles open, switch and close the panel; knowledge opens once', () => {
        const { onOpenKnowledge } = setup();
        const aside = document.querySelector('.reply-auxiliary') as HTMLElement;
        fireEvent.click(screen.getByTitle('知识库'));
        expect(onOpenKnowledge).toHaveBeenCalledWith(email);
        expect(screen.getByTitle('知识库').getAttribute('aria-pressed')).toBe('true');
        expect(aside.hidden).toBe(false);
        fireEvent.click(screen.getByTitle('知识库'));
        expect(aside.hidden).toBe(true);
        expect(screen.getByTitle('知识库').getAttribute('aria-pressed')).toBe('false');
    });

    it('panel header switches tabs and the close button collapses the panel', () => {
        setup({ knowledgePanel: true });
        const aside = document.querySelector('.reply-auxiliary') as HTMLElement;
        fireEvent.click(screen.getByRole('tab', { name: '知识库' }));
        expect(screen.getByRole('tab', { name: '知识库' }).getAttribute('aria-selected')).toBe('true');
        fireEvent.click(screen.getByRole('tab', { name: 'FAQ' }));
        expect(screen.getByRole('tab', { name: 'FAQ' }).getAttribute('aria-selected')).toBe('true');
        fireEvent.click(screen.getByRole('button', { name: '关闭侧栏' }));
        expect(aside.hidden).toBe(true);
    });

    it('renders the knowledge panel embedded so it drops its own close controls', () => {
        setup({ knowledgePanel: true });
        expect(screen.getByTestId('kp-probe').textContent).toBe('embedded');
    });

    it('only shows permitted tabs', () => {
        setup({ canUseReplyFaq: false });
        expect(screen.queryByRole('tab', { name: 'FAQ' })).toBeNull();
        expect(screen.queryByTitle('FAQ')).toBeNull();
        expect(screen.getByRole('tab', { name: '知识库' })).toBeTruthy();
    });
});
