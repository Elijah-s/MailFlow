'use strict';

const { failure } = require('./errors');
const { stripMarker, displayMarkdown } = require('./markdownImages');
const { diffRows, buildDiff } = require('./diff');
const PROTECTED_PHRASES = ['内部确认', '以本条为准', '以手册为准', '来源：'];

function checkChanges(before, after, { source, knowledgeBaseName = '', knownProducts = [] } = {}) {
    if (stripMarker(before).trimEnd() === stripMarker(after).trimEnd()) throw failure('文档内容没有变化', 422, 'NO_CHANGE');
    const warnings = [];
    const beforeText = displayMarkdown(before);
    const afterText = displayMarkdown(after);
    const protectedLines = beforeText.split('\n').filter(line => PROTECTED_PHRASES.some(phrase => line.includes(phrase)));
    if (protectedLines.some(line => !afterText.split('\n').includes(line))) {
        warnings.push({ code: 'PROTECTED_REMOVED', message: '原文中的固定规则或来源说明被修改，请核对后再入库' });
    }
    const products = Array.isArray(knownProducts) ? knownProducts.filter(Boolean) : [];
    const otherProducts = products.filter(product => !knowledgeBaseName.toLowerCase().includes(product.toLowerCase())
        && !beforeText.toLowerCase().includes(product.toLowerCase()) && afterText.toLowerCase().includes(product.toLowerCase()));
    if (otherProducts.length) warnings.push({ code: 'OTHER_PRODUCT', message: `新增了其他业务线名称（${otherProducts.join('、')}），请确认没有混用规则` });
    if (source === 'instruction') {
        const rows = diffRows(before, after);
        const removed = rows.filter(row => row.type === 'remove' && row.text.trim()).length;
        const added = rows.filter(row => row.type === 'add' && row.text.trim()).length;
        const changed = Math.max(removed, added);
        const baseLines = beforeText.split('\n').filter(line => line.trim()).length;
        const visible = buildDiff(before, after);
        const hunks = visible.filter((row, i) => row.type !== 'skip' && (i === 0 || visible[i - 1].type === 'skip')).length;
        if (changed > baseLines * 0.3 || hunks > 3) warnings.push({ code: 'LARGE_CHANGE', message: '修改范围较大，请确认仅包含本次要求的内容' });
    }
    return warnings;
}

module.exports = { checkChanges,  };
