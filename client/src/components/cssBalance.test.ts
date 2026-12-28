import { describe, expect, it } from 'vitest';

// An unclosed block silently swallows every rule after it; catch it before it ships.
const sheets = import.meta.glob('./*.css', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

describe('component stylesheets', () => {
    it('loads the stylesheets', () => expect(Object.keys(sheets).length).toBeGreaterThan(10));
    for (const [file, source] of Object.entries(sheets)) {
        it(`${file} has balanced braces`, () => {
            const css = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
            let depth = 0;
            let lowest = 0;
            for (const char of css) {
                if (char === '{') depth += 1;
                if (char === '}') depth -= 1;
                lowest = Math.min(lowest, depth);
            }
            expect(lowest).toBe(0);
            expect(depth).toBe(0);
        });
    }
});
