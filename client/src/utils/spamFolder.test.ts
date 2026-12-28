import { describe, expect, it } from 'vitest';
import { isSpamFolderName } from './spamFolder';

describe('isSpamFolderName', () => {
    it('recognises Chinese ad, provider bulk and quarantine folders case-insensitively', () => {
        for (const folder of ['广告邮件', 'Bulk', 'BULK Mail', 'Quarantine', 'Junk', 'Spam', '垃圾邮件', '[Gmail]/Spam']) {
            expect(isSpamFolderName(folder)).toBe(true);
        }
    });

    it('keeps the recipient inbox and other folders out of the spam set', () => {
        for (const folder of ['INBOX', '收件箱', 'Sent', 'Drafts', '已删除', undefined]) {
            expect(isSpamFolderName(folder)).toBe(false);
        }
    });
});
