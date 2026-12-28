const test = require('node:test');
const assert = require('node:assert/strict');

const apiRouter = require('../routes/api');
const { AttachmentValidationError } = require('../services/replyAttachmentService');
const { OutboundSendError, OUTBOUND_SEND_CODES } = require('../services/outboundSendService');

const { getReplyErrorResponse } = apiRouter._internal;

test('reply route maps only bounded attachment validation errors to 4xx', () => {
    const validationError = new AttachmentValidationError('附件资源无效');
    assert.deepEqual(getReplyErrorResponse(validationError), {
        status: 400,
        message: '附件资源无效',
    });

    const totalTooLarge = new AttachmentValidationError(
        '附件总大小超过限制（每封邮件最多 25MB）',
        'ATTACHMENTS_TOTAL_TOO_LARGE',
    );
    assert.deepEqual(getReplyErrorResponse(totalTooLarge), {
        status: 400,
        message: '附件总大小超过限制（每封邮件最多 25MB）',
    });

    const untrustedStatus = Object.assign(new Error('internal failure'), { status: 400 });
    assert.deepEqual(getReplyErrorResponse(untrustedStatus), {
        status: 500,
        message: 'internal failure',
    });
});

test('reply and forward routes preserve outbound 202/409 status and typed codes', () => {
    assert.deepEqual(
        apiRouter._internal.getReplyErrorResponse(new OutboundSendError(
            OUTBOUND_SEND_CODES.ACTIVE,
            '处理中',
            202,
            { status: 'sending' },
        )),
        {
            status: 202,
            message: '处理中',
            code: OUTBOUND_SEND_CODES.ACTIVE,
            details: { status: 'sending' },
        },
    );
    assert.deepEqual(
        apiRouter._internal.getReplyErrorResponse(new OutboundSendError(
            OUTBOUND_SEND_CODES.UNKNOWN,
            '结果未知',
            409,
        )),
        {
            status: 409,
            message: '结果未知',
            code: OUTBOUND_SEND_CODES.UNKNOWN,
            details: undefined,
        },
    );
});
