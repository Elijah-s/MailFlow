const { Op } = require('sequelize');

// In-scope folder logic (owner confirmed)
const INBOX_FOLDERS = Object.freeze([
    'INBOX',
    '收件箱',
]);

const IN_SCOPE_FOLDERS = Object.freeze([
    'INBOX',
    '收件箱',
    '垃圾邮件',
    'Junk',
    'Spam',
]);

const OUT_OF_SCOPE_FOLDERS = Object.freeze([
    'Trash',
    'Deleted',
    '已删除',
    '已发送',
    '草稿箱',
]);

function buildIncomingInScopeEmailWhere(extraWhere = {}) {
    return {
        ...extraWhere,
        direction: 'incoming',
        folder: {
            [Op.in]: IN_SCOPE_FOLDERS,
            [Op.notIn]: OUT_OF_SCOPE_FOLDERS,
        },
    };
}

function buildIncomingInboxEmailWhere(extraWhere = {}) {
    return {
        ...extraWhere,
        direction: 'incoming',
        folder: {
            [Op.in]: INBOX_FOLDERS,
            [Op.notIn]: OUT_OF_SCOPE_FOLDERS,
        },
    };
}

module.exports = {
    INBOX_FOLDERS,
    IN_SCOPE_FOLDERS,
    OUT_OF_SCOPE_FOLDERS,
    buildIncomingInScopeEmailWhere,
    buildIncomingInboxEmailWhere,
};
