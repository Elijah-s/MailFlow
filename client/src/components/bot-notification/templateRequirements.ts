import type { BotNotificationTemplateVariable } from '../../api/client';

export function getRequiredVariableGroups(variables: BotNotificationTemplateVariable[]): BotNotificationTemplateVariable[][] {
    return variables.filter(variable => variable.required).map(variable => [
        variable,
        ...variables.filter(candidate => candidate.key !== variable.key && variable.requiredAlternatives?.includes(candidate.key)),
    ]);
}

export function getTemplateError(
    value: string,
    variables: BotNotificationTemplateVariable[],
    characterLimit: number,
): string | null {
    const characterCount = Array.from(value).length;
    if (characterCount === 0) return '消息模板不能为空。';
    if (characterCount > characterLimit) return `消息模板不能超过 ${characterLimit} 个字符。`;
    const missing = getRequiredVariableGroups(variables).filter(group => !group.some(variable => value.includes(variable.token)));
    if (missing.length > 0) {
        return `缺少必填变量：${missing.map(group => group.map(variable => variable.label).join(' / ')).join('、')}。`;
    }
    return null;
}
