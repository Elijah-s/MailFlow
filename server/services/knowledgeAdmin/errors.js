'use strict';

function failure(message, statusCode = 422, code) {
    return Object.assign(new Error(message), { status: statusCode, statusCode, ...(code ? { code } : {}) });
}

module.exports = { failure };
