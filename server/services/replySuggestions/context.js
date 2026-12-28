// Soft budgets apply to optional evidence only. Never cut a customer question or a safety rule.
function withinBudget(blocks, remaining) {
    const picked = new Set();
    for (const block of blocks) {
        if (!block || picked.has(block) || block.length > remaining) continue;
        picked.add(block);
        remaining -= block.length;
    }
    return [...picked];
}
module.exports = {withinBudget};
