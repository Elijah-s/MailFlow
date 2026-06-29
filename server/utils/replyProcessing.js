const TERMINAL_REPLY_PROCESS_STATUSES = ['replied_closed', 'replied_followup', 'on_hold'];

function normalizeHandlingStatus(value) {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    return normalized || null;
}

function isTerminalReplyProcessStatus(value) {
    const normalized = normalizeHandlingStatus(value);
    return normalized ? TERMINAL_REPLY_PROCESS_STATUSES.includes(normalized) : false;
}

function deriveIsRepliedFromHandlingStatus(value) {
    return isTerminalReplyProcessStatus(value);
}

function isHandledByReplyProcess(record) {
    if (!record) return false;
    return Boolean(record.isReplied) || isTerminalReplyProcessStatus(record.handlingStatus);
}

function buildReplyProcessWhere({ handled, Op }) {
    if (handled) {
        return {
            [Op.or]: [
                { isReplied: true },
                { handlingStatus: { [Op.in]: TERMINAL_REPLY_PROCESS_STATUSES } },
            ],
        };
    }

    return {
        [Op.and]: [
            {
                [Op.or]: [
                    { isReplied: false },
                    { isReplied: { [Op.is]: null } },
                ],
            },
            {
                [Op.or]: [
                    { handlingStatus: { [Op.is]: null } },
                    { handlingStatus: { [Op.notIn]: TERMINAL_REPLY_PROCESS_STATUSES } },
                ],
            },
        ],
    };
}

module.exports = {
    TERMINAL_REPLY_PROCESS_STATUSES,
    normalizeHandlingStatus,
    isTerminalReplyProcessStatus,
    deriveIsRepliedFromHandlingStatus,
    isHandledByReplyProcess,
    buildReplyProcessWhere,
};
