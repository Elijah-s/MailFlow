import { describe, expect, it } from 'vitest';

import { reconcileReplyFaqWorkspace } from './replyFaqForm';

const items = [{ id: 1 }, { id: 2 }];

describe('reconcileReplyFaqWorkspace', () => {
    it('keeps create mode during list refresh', () => {
        expect(reconcileReplyFaqWorkspace(
            { mode: 'create', selectedId: null },
            items,
            { initialAutoSelect: true }
        )).toEqual({ mode: 'create', selectedId: null });
    });

    it('does not drop edit mode when filtering hides the selected item', () => {
        expect(reconcileReplyFaqWorkspace(
            { mode: 'edit', selectedId: 99 },
            items
        )).toEqual({ mode: 'edit', selectedId: 99 });
    });

    it('auto-selects the first item only for initial idle load', () => {
        expect(reconcileReplyFaqWorkspace(
            { mode: 'idle', selectedId: null },
            items,
            { initialAutoSelect: true }
        )).toEqual({ mode: 'edit', selectedId: 1 });
    });

    it('uses preferred selection after a successful edit save', () => {
        expect(reconcileReplyFaqWorkspace(
            { mode: 'edit', selectedId: 1 },
            items,
            { preferredSelectedId: 2 }
        )).toEqual({ mode: 'edit', selectedId: 2 });
    });

    it('keeps the edited item selected when it is hidden by current filters', () => {
        expect(reconcileReplyFaqWorkspace(
            { mode: 'edit', selectedId: 3 },
            items,
            { preferredSelectedId: 3 }
        )).toEqual({ mode: 'edit', selectedId: 3 });
    });
});
