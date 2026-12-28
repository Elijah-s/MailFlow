'use strict';

const { diffLines } = require('diff');
const { displayMarkdown } = require('./markdownImages');

function diffRows(before, after) {
    return diffLines(displayMarkdown(before), displayMarkdown(after)).flatMap(part => {
        const lines = part.value.split('\n');
        if (lines.at(-1) === '') lines.pop();
        return lines.map(text => ({ type: part.added ? 'add' : part.removed ? 'remove' : 'context', text }));
    });
}

function buildDiff(before, after) {
    const rows = diffRows(before, after);
    const visible = new Set();
    rows.forEach((row, i) => {
        if (row.type !== 'context') for (let n = Math.max(0, i - 3); n <= Math.min(rows.length - 1, i + 3); n += 1) visible.add(n);
    });
    const result = [];
    let skipped = 0;
    rows.forEach((row, i) => {
        if (!visible.has(i)) { skipped += 1; return; }
        if (skipped) { result.push({ type: 'skip', count: skipped }); skipped = 0; }
        result.push(row);
    });
    if (skipped) result.push({ type: 'skip', count: skipped });
    return result;
}

module.exports = { diffRows, buildDiff };
