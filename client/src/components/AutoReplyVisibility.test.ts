import { describe, expect, it } from 'vitest';
import shellSource from './Shell.tsx?raw';
import mailDetailSource from './MailDetail.tsx?raw';

describe('AutoReply visibility rules', () => {
    it('uses shared permission helper for sidebar AutoReply entry', () => {
        expect(shellSource).toContain('canAccessAutoReplyForUser(user)');
        const match = shellSource.match(/const canAccessAutoReply =[\s\S]*?;/);
        expect(match?.[0]).toBeDefined();
        expect(match?.[0]).toContain('canAccessAutoReplyForUser');
    });

    it('uses shared permission helper for MailDetail AutoReply V3 button', () => {
        expect(mailDetailSource).toContain('canTriggerAutoReply(currentUser)');
        const match = mailDetailSource.match(/const canGenerateAIDraft =[\s\S]*?;/);
        expect(match?.[0]).toBeDefined();
        expect(match?.[0]).toContain('canTriggerAutoReply');
    });
});
