const SPAM_CATEGORY = 'spam';
const DUPLICATE_SYSTEM_CATEGORY = 'duplicate';
const DUPLICATE_REQUIRED_HANDLING_STATUS = 'replied_closed';

function normalizeOptionalString(value) {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    return normalized || null;
}

function resolveCloseEmailWorkflow({
    reason,
    category,
    handlingStatus,
    existingCategory,
    existingHandlingStatus,
} = {}) {
    const normalizedReason = normalizeOptionalString(reason);
    const requestedCategory = normalizeOptionalString(category);
    const requestedHandlingStatus = normalizeOptionalString(handlingStatus);

    if (normalizedReason === DUPLICATE_SYSTEM_CATEGORY) {
        const effectiveCategory = requestedCategory || normalizeOptionalString(existingCategory);
        const effectiveHandlingStatus = requestedHandlingStatus || normalizeOptionalString(existingHandlingStatus);

        if (!effectiveCategory || effectiveCategory === DUPLICATE_SYSTEM_CATEGORY) {
            return { ok: false, error: '重复邮件请先选择真实问题类型' };
        }
        if (effectiveCategory === SPAM_CATEGORY) {
            return { ok: false, error: '重复邮件不能使用垃圾邮件分类，请选择真实问题类型' };
        }
        if (effectiveHandlingStatus !== DUPLICATE_REQUIRED_HANDLING_STATUS) {
            return { ok: false, error: '重复邮件请先选择处理状态“回复-完结”' };
        }

        return {
            ok: true,
            category: effectiveCategory,
            handlingStatus: DUPLICATE_REQUIRED_HANDLING_STATUS,
            shouldMoveToSpam: false,
        };
    }

    const handlingStatusToUse = requestedCategory === SPAM_CATEGORY ? 'on_hold' : DUPLICATE_REQUIRED_HANDLING_STATUS;

    return {
        ok: true,
        category: requestedCategory,
        handlingStatus: handlingStatusToUse,
        shouldMoveToSpam: requestedCategory === SPAM_CATEGORY,
    };
}

module.exports = {
    DUPLICATE_REQUIRED_HANDLING_STATUS,
    DUPLICATE_SYSTEM_CATEGORY,
    SPAM_CATEGORY,
    resolveCloseEmailWorkflow,
};
