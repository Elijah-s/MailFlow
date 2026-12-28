import { describe, expect, it } from 'vitest';

import type { BotNotificationTemplateVariable } from '../../api/client';
import { getRequiredVariableGroups, getTemplateError } from './templateRequirements';

const original: BotNotificationTemplateVariable = {
    key: 'summary', token: '{{summary}}', label: 'Summary', required: true, example: 'summary',
};
const alternative: BotNotificationTemplateVariable = {
    key: 'details', token: '{{details}}', label: 'Details', required: false, example: 'details',
};
const variables = [{ ...original, requiredAlternatives: ['details'] }, alternative];

describe('template requirements metadata', () => {
    it.each(['{{summary}}', '{{details}}', '{{summary}}\n{{details}}'])('accepts %s using metadata tokens', template => {
        expect(getTemplateError(template, variables, 2000)).toBeNull();
    });

    it('rejects a missing group and does not infer alternatives from token-shaped text', () => {
        expect(getTemplateError('details', variables, 2000)).toBe('缺少必填变量：Summary / Details。');
        expect(getTemplateError('{{details}}', [original, alternative], 2000)).toBe('缺少必填变量：Summary。');
        expect(getTemplateError('{{summary}}', [original, alternative], 2000)).toBeNull();
    });

    it('keeps other required tokens mandatory and empty alternative lists backward compatible', () => {
        const independent = { key: 'count', token: '{{count}}', label: 'Count', required: true, example: '1' };
        expect(getTemplateError('{{details}}', [...variables, independent], 2000)).toBe('缺少必填变量：Count。');
        const noAlternatives = { ...original, requiredAlternatives: [] };
        expect(getRequiredVariableGroups([noAlternatives, alternative])).toEqual([[noAlternatives]]);
    });

    it('resolves only declared variables and never fabricates an alternative token', () => {
        expect(getRequiredVariableGroups([variables[0]])).toEqual([[variables[0]]]);
        expect(getTemplateError('{{details}}', [variables[0]], 2000)).toBe('缺少必填变量：Summary。');
    });

    it('preserves empty and Unicode character-limit validation', () => {
        expect(getTemplateError('', [], 2)).toBe('消息模板不能为空。');
        expect(getTemplateError('邮件', [], 2)).toBeNull();
        expect(getTemplateError('邮件数', [], 2)).toBe('消息模板不能超过 2 个字符。');
    });
});
