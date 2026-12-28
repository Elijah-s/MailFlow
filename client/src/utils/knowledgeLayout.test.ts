// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { clampDockWidth, readDockWidth, readLayoutPref, resolveKnowledgeLayout } from './knowledgeLayout';

afterEach(() => localStorage.clear());

describe('resolveKnowledgeLayout', () => {
    it('auto docks only when the detail keeps at least 1000px', () => {
        expect(resolveKnowledgeLayout('auto', 1400, 400)).toBe('dock');
        expect(resolveKnowledgeLayout('auto', 1399, 400)).toBe('float');
    });
    it('dock needs at least 640px left for the detail', () => {
        expect(resolveKnowledgeLayout('dock', 1040, 400)).toBe('dock');
        expect(resolveKnowledgeLayout('dock', 1039, 400)).toBe('float');
    });
    it('float never docks', () => {
        expect(resolveKnowledgeLayout('float', 5000, 400)).toBe('float');
    });
});

describe('knowledge layout storage', () => {
    it('falls back on missing or invalid values', () => {
        expect(readLayoutPref()).toBe('auto');
        localStorage.setItem('knowledge-layout', 'weird');
        expect(readLayoutPref()).toBe('auto');
        localStorage.setItem('knowledge-layout', 'dock');
        expect(readLayoutPref()).toBe('dock');
        expect(readDockWidth()).toBe(400);
        localStorage.setItem('knowledge-dock-width', '9000');
        expect(readDockWidth()).toBe(640);
        expect(clampDockWidth(10)).toBe(340);
    });
});
