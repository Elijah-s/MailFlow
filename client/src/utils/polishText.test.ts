import { describe, expect, it } from 'vitest';
import { parseSmartPolishStreamPreview, stripPolishMarkdownPreview } from './polishText';

describe('stripPolishMarkdownPreview', () => {
    it.each([
        ['**Studio**', 'Studio'],
        ['进入 **Studio (工作室) ** 模式', '进入 Studio (工作室) 模式'],
        ['进入 **Studio (工作室) **模式', '进入 Studio (工作室)模式'],
        ['**Studio (工作室) **和 **Story (故事) **模式', 'Studio (工作室)和 Story (故事)模式'],
        ['在 **Standard (标准) ** 或 **Advanced (高级) ** 模式中选择。', '在 Standard (标准) 或 Advanced (高级) 模式中选择。'],
        ['**19.99 USD**', '19.99 USD'],
        ['**10:30 AM**', '10:30 AM'],
        ['**10,000 credits**', '10,000 credits'],
        ['**19.99 USD** and **20.00 USD**', '19.99 USD and 20.00 USD'],
        ['请选*Studio*模式', '请选Studio模式'],
        ['进入__Studio__模式', '进入Studio模式'],
        ['_Studio_', 'Studio'],
        ['~~Studio~~', 'Studio'],
        ['***Studio***', 'Studio'],
        ['`Studio`', 'Studio'],
        ['```Hello```', 'Hello'],
        ['**20**', '20'],
        ['**#12345**', '#12345'],
        ['**$19.99**', '$19.99'],
        ['**Studio 2026**', 'Studio 2026'],
        ['[Studio](https://alpha.example.com/studio)', 'Studio (https://alpha.example.com/studio)'],
        ['[Wiki](https://en.wikipedia.org/wiki/Article_(example))', 'Wiki (https://en.wikipedia.org/wiki/Article_(example))'],
        ['**https://example.com/a__b**', 'https://example.com/a__b'],
        ['~~https://example.com~~', 'https://example.com'],
        ['__https://example.com/a__', 'https://example.com/a'],
        ['https://a.com，选择**Studio**。', 'https://a.com，选择Studio。'],
        ['https://example.com/?filter=*abc*&id=1', 'https://example.com/?filter=*abc*&id=1'],
        ['https://example.com/a**b**c', 'https://example.com/a**b**c'],
        ['__team__@example.com', '__team__@example.com'],
        ['j**n@example.com', 'j**n@example.com'],
        ['**support@example.com**', 'support@example.com'],
        ['2**3 + 4**5', '2**3 + 4**5'],
        ['****1234 and ****5678', '****1234 and ****5678'],
        ['卡号 **1234 和 **5678', '卡号 **1234 和 **5678'],
        ['卡号 **1234、**5678', '卡号 **1234、**5678'],
        ['尾号**1234、尾号**5678', '尾号**1234、尾号**5678'],
        ['卡号 **1234，请打开 **Studio**。', '卡号 **1234，请打开 Studio。'],
        ['Card **1234: open **Studio**.', 'Card **1234: open Studio.'],
        ['Card **1234 open **Studio**.', 'Card **1234 open Studio.'],
        ['***1234 and ***5678', '***1234 and ***5678'],
        ['**https://a.example/?filter=*abc***', 'https://a.example/?filter=*abc*'],
        ['**Email:**support@example.com', 'Email:support@example.com'],
        ['****', ''],
        ['Hello\n****\nWorld', 'Hello\nWorld'],
        ['**Team *VIP***', 'Team VIP'],
        ['2 * 3 * 4', '2 * 3 * 4'],
        ['5* rating', '5* rating'],
        ['*Note: prices may vary', '*Note: prices may vary'],
        ['a*b*c and order_id_123 and #12345', 'a*b*c and order_id_123 and #12345'],
        ['    # Studio', 'Studio'],
        ['# # # # # # Studio', 'Studio'],
        ['**# Studio**', 'Studio'],
        ['** *Studio* **', 'Studio'],
    ])('sanitizes %s -> %s idempotently', (input, expected) => {
        const once = stripPolishMarkdownPreview(input);
        expect(once).toBe(expected);
        expect(stripPolishMarkdownPreview(once)).toBe(once);
    });

    it('hides unclosed streaming bold prefixes without flickering and preserves masked digits', () => {
        expect(stripPolishMarkdownPreview('进入 **Stu', { streaming: true })).toBe('进入 Stu');
        expect(stripPolishMarkdownPreview('进入 **Studio (工作室) ', { streaming: true })).toBe('进入 Studio (工作室)');
        expect(stripPolishMarkdownPreview('进入 **Studio (工作室) *', { streaming: true })).toBe('进入 Studio (工作室)');
        expect(stripPolishMarkdownPreview('进入 **Studio (工作室) **', { streaming: true })).toBe('进入 Studio (工作室)');
        expect(stripPolishMarkdownPreview('**Team *VIP***', { streaming: true })).toBe('Team VIP');
        // Character-by-character streaming check for **Team *VIP*** has no raw ** leak
        const sigSample = '**Team *VIP***';
        for (let len = 1; len <= sigSample.length; len++) {
            expect(stripPolishMarkdownPreview(sigSample.slice(0, len), { streaming: true })).not.toContain('**');
        }
        expect(stripPolishMarkdownPreview('卡号 **1234', { streaming: true })).toBe('卡号 **1234');
        expect(stripPolishMarkdownPreview('*Note: pending', { streaming: true })).toBe('*Note: pending');
    });
});

describe('parseSmartPolishStreamPreview', () => {
    it('hides split protocol headers and trailing markers while streaming', () => {
        expect(parseSmartPolishStreamPreview('[DETECTED_LANG', { streaming: true })).toEqual({
            reply: '',
            zhReview: '',
        });
        expect(
            parseSmartPolishStreamPreview('[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\nUsa **Stu', { streaming: true }),
        ).toEqual({
            reply: 'Usa Stu',
            zhReview: '',
        });
        expect(
            parseSmartPolishStreamPreview('[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\nUsa **Studio**.\n<<<ZH_REV', { streaming: true }),
        ).toEqual({
            reply: 'Usa Studio.',
            zhReview: '',
        });
        expect(
            parseSmartPolishStreamPreview(
                '[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\n**Subject:** Hi\n\nUsa **Studio**.\n<<<ZH_REVIEW>>>\n主题：你好\n\n请使用 **Studio (工作室) *',
                { stripLeadingSubject: true, streaming: true },
            ),
        ).toEqual({
            reply: 'Usa Studio.',
            zhReview: '请使用 Studio (工作室)',
        });
    });
});
