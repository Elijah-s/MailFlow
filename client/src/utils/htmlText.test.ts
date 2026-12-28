// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { extractEmailTranslationSourceText, stripHtmlToText } from './htmlText';

// Shared cross-layer HTML fixture table (kept identical to backend server/tests/htmlTextAndTranslationReuse.test.js)
const SHARED_HTML_FIXTURES = [
    {
        name: 'HTML5 Cyrillic named entities',
        html: '<p>&Ecy;&tcy;&ocy; &pcy;&rcy;&icy;&mcy;&iecy;&rcy;</p>',
        expected: 'Это пример',
    },
    {
        name: 'Single-pass decoding prevents double-decoding literal entities',
        html: '<p>&Ecy; &amp;Ecy; &amp;#1088; &amp;lt;tag&amp;gt;</p>',
        expected: 'Э &Ecy; &#1088; &lt;tag&gt;',
    },
    {
        name: 'Hex and astral decimal numeric entities',
        html: '<p>&#x41F;&#x440;&#x438;&#x432;&#x435;&#x442; &#128512;</p>',
        expected: 'Привет 😀',
    },
    {
        name: 'Math angle brackets preserved like browser DOMParser',
        html: '<p>a < 3 and b > 5</p>',
        expected: 'a < 3 and b > 5',
    },
    {
        name: 'Split entity across inline tags is not merged',
        html: '<p>&E<span></span>cy;</p>',
        expected: '&Ecy;',
    },
    {
        name: 'Head/title/script/style/noscript/template skipped (image-only HTML)',
        html: '<html><head><title>Notice</title><style>.a{color:red}</style></head><body><img src="https://example.com/a.png"/><script>alert(1)</script><noscript>js</noscript><template>tpl</template></body></html>',
        expected: '',
    },
    {
        name: 'Inline body title tag skipped just like backend htmlparser2',
        html: '<p>Hello</p><title>Hidden</title><p>World</p>',
        expected: 'Hello\nWorld',
    },
    {
        name: 'Table cells separated with spaces and rows with newlines',
        html: '<table><tr><td>Refund $10</td><td>remaining</td></tr><tr><td>Order</td><td>#42</td></tr></table>',
        expected: 'Refund $10 remaining\nOrder #42',
    },
    {
        name: 'Break and horizontal rule create line breaks',
        html: 'Line 1<br/>Line 2<hr>Line 3',
        expected: 'Line 1\nLine 2\nLine 3',
    },
    {
        name: 'Table caption (closed and unclosed) emits newline consistently',
        html: '<table><caption>Caption</caption><tr><td>A</td><td>B</td></tr></table>',
        expected: 'Caption\nA B',
    },
    {
        name: 'Unclosed table caption matches backend htmlparser2',
        html: '<table><caption>Caption<tr><td>A</td><td>B</td></tr></table>',
        expected: 'Caption\nA B',
    },
];

describe('htmlText cross-layer contract', () => {
    for (const fixture of SHARED_HTML_FIXTURES) {
        it(fixture.name, () => {
            expect(stripHtmlToText(fixture.html)).toBe(fixture.expected);
        });
    }

    it('extractEmailTranslationSourceText prioritizes htmlBody and never HTML-parses plain-text-only emails', () => {
        expect(extractEmailTranslationSourceText({
            htmlBody: '<p>&Ecy;&tcy;&ocy;</p>',
            body: 'fallback',
        })).toBe('Это');

        expect(extractEmailTranslationSourceText({
            htmlBody: null,
            body: 'a < 3 and b > 5 literal &Ecy; text',
        })).toBe('a < 3 and b > 5 literal &Ecy; text');
    });
});
