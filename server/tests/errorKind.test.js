const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyError } = require('../utils/errorKind');
const { installSafeConsole, sanitizeString } = require('../utils/safeConsole');

function classify(value) {
    return classifyError(value);
}

test('classifyError reports timeout failures from names, codes and causes', () => {
    assert.deepEqual(classify(Object.assign(new Error('private'), { name: 'TimeoutError' })), {
        kind: 'timeout', status: null,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { code: 'ETIMEDOUT', status: 504 })), {
        kind: 'timeout', status: 504,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { code: 'AI_EXECUTION_DEADLINE' })), {
        kind: 'timeout', status: null,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), {
        cause: Object.assign(new Error('private'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    })), { kind: 'timeout', status: null });
});

test('classifyError reports aborted failures without treating them as timeouts', () => {
    assert.deepEqual(classify(Object.assign(new Error('private'), { name: 'AbortError' })), {
        kind: 'aborted', status: null,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { code: 'ABORT_ERR' })), {
        kind: 'aborted', status: null,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { code: 'AI_EXECUTION_CANCELLED', status: 499 })), {
        kind: 'aborted', status: 499,
    });
});

test('classifyError reports upstream HTTP 4xx and 5xx statuses from structural fields', () => {
    assert.deepEqual(classify(Object.assign(new Error('private'), { status: 429 })), {
        kind: 'upstream_4xx', status: 429,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { statusCode: 404 })), {
        kind: 'upstream_4xx', status: 404,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { response: { status: 400 } })), {
        kind: 'upstream_4xx', status: 400,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { status: '502' })), {
        kind: 'upstream_5xx', status: 502,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { cause: { response: { status: 503 } } })), {
        kind: 'upstream_5xx', status: 503,
    });
});

test('classifyError reports network failures from transport codes', () => {
    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_RESPONSE_STATUS_CODE']) {
        assert.deepEqual(classify(Object.assign(new Error('private'), { code })), {
            kind: 'network', status: null,
        });
    }
    assert.deepEqual(classify(Object.assign(new Error('private'), {
        cause: Object.assign(new Error('private'), { code: 'EAI_AGAIN' }),
    })), { kind: 'network', status: null });
});

test('classifyError reports parse failures from SyntaxError only', () => {
    assert.deepEqual(classify(new SyntaxError('private')), { kind: 'parse', status: null });
});

test('classifyError reports missing or invalid configuration', () => {
    for (const code of ['API_NOT_CONFIGURED', 'AI_NOT_CONFIGURED', 'BOT_NOTIFICATION_CONFIG_MISSING', 'INVALID_API_KEY']) {
        assert.deepEqual(classify(Object.assign(new Error('private'), { code })), {
            kind: 'config', status: null,
        });
    }
    assert.deepEqual(classify(Object.assign(new Error('private'), { code: 'API_NOT_CONFIGURED', status: 503 })), {
        kind: 'config', status: 503,
    });
});

test('classifyError defaults to other and never reads the message text', () => {
    assert.deepEqual(classify(Object.assign(new Error('private'), { status: 418 })), {
        kind: 'upstream_4xx', status: 418,
    });
    assert.deepEqual(classify(Object.assign(new Error('private'), { status: 302 })), {
        kind: 'other', status: 302,
    });

    const error = new Error('private');
    Object.defineProperty(error, 'message', {
        configurable: true,
        get() {
            throw new Error('message must not be read');
        },
    });
    assert.deepEqual(classify(error), { kind: 'other', status: null });
    assert.deepEqual(classify(Object.assign(new Error('private'), { code: 'NOT_A_REAL_CODE' })), {
        kind: 'other', status: null,
    });
});

test('safe console keeps the failure category log line intact', () => {
    const line = '[Smart Polish Stream] failed kind=timeout status=-';
    const workerLine = '[ReplySuggestions] row=42 failed kind=upstream_5xx status=502 attempt=2 retry=true';
    assert.equal(sanitizeString(line), line);
    assert.equal(sanitizeString(workerLine), workerLine);
    assert.match(sanitizeString(line), /kind=timeout/);

    const captured = [];
    const target = { error: (...args) => captured.push(args) };
    assert.equal(installSafeConsole({ force: true, target }), true);
    target.error(line);
    assert.deepEqual(captured, [[line]]);
});
