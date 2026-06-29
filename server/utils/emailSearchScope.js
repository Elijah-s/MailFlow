function buildIncomingDirectionWhere(Op) {
    return { [Op.or]: [null, 'incoming'] };
}

function shouldRestrictSearchToIncoming({ folder, hasWorkflowFilters } = {}) {
    const normalizedFolder = String(folder || '').trim();
    if (normalizedFolder) {
        return normalizedFolder !== '已发送';
    }
    return Boolean(hasWorkflowFilters);
}

module.exports = {
    buildIncomingDirectionWhere,
    shouldRestrictSearchToIncoming,
};
