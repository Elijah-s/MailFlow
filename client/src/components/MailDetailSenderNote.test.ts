import { describe, expect, it } from 'vitest';
import mailDetailSource from './MailDetail.tsx?raw';

describe('MailDetail sender note integration', () => {
    it('loads and saves sender common notes through the sender-note API', () => {
        expect(mailDetailSource).toContain('api.getSenderNote(email.id)');
        expect(mailDetailSource).toContain('api.saveSenderNote(email.id, notesInput)');

        const saveHandler = mailDetailSource.match(/const handleSaveNotes = async \(\) => \{[\s\S]*?\n\s{4}\};/);
        expect(saveHandler?.[0]).toBeDefined();
        expect(saveHandler?.[0]).not.toContain('api.updateEmail');
        expect(saveHandler?.[0]).not.toContain('updateEmailState({ notes');
    });

    it('keeps historical per-email notes read-only in the note popover', () => {
        expect(mailDetailSource).toContain('历史单封邮件备注');
        expect(mailDetailSource).toContain('senderNoteData.historicalNotes.map');
        expect(mailDetailSource).toContain('item.isCurrentEmail');

        const historyBlock = mailDetailSource.match(/<div className="notes-history">[\s\S]*?<\/div>\s*<div className="notes-popover-actions">/);
        expect(historyBlock?.[0]).toBeDefined();
        expect(historyBlock?.[0]).not.toContain('onChange=');
        expect(historyBlock?.[0]).not.toContain('<textarea');
    });
});
