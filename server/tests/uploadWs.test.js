const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
const WS_MODULE_PATH = require.resolve('../ws/uploadWs');
const TOKEN_MODULE_PATH = require.resolve('../services/scopedAccessTokens');
const PERMISSIONS_MODULE_PATH = require.resolve('../middleware/permissions');

function makeFtypBox(majorBrand = 'isom', compatibleBrand = 'mp42') {
    const buffer = Buffer.alloc(20);
    buffer.writeUInt32BE(20, 0);
    buffer.write('ftyp', 4, 4, 'ascii');
    buffer.write(majorBrand, 8, 4, 'ascii');
    buffer.writeUInt32BE(0x200, 12);
    buffer.write(compatibleBrand, 16, 4, 'ascii');
    return buffer;
}

function installModule(pathname, exports) {
    const previous = require.cache[pathname];
    require.cache[pathname] = { id: pathname, filename: pathname, loaded: true, exports };
    return () => {
        if (previous) require.cache[pathname] = previous;
        else delete require.cache[pathname];
    };
}

async function withUploadServer(run) {
    const restores = [
        installModule(TOKEN_MODULE_PATH, {
            SCOPED_ACCESS_PURPOSES: { UPLOAD_WS: 'upload_ws', UPLOAD_FILE: 'upload_file' },
            authenticateScopedAccessToken: async () => ({ id: 1, username: 'ws-test' }),
            issueScopedAccessToken: () => 'scoped-file-token',
        }),
        installModule(PERMISSIONS_MODULE_PATH, {
            hasPermission: () => true,
            PERMISSIONS: { EMAIL_WRITE: 'email.write' },
        }),
    ];
    delete require.cache[WS_MODULE_PATH];
    const { attachUploadWebsocket } = require(WS_MODULE_PATH);
    const server = http.createServer();
    attachUploadWebsocket(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
        return await run(server.address().port);
    } finally {
        await new Promise(resolve => server.close(resolve));
        delete require.cache[WS_MODULE_PATH];
        restores.reverse().forEach(restore => restore());
    }
}

function uploadViaWebSocket(port, { filename, mime, content, kind = 'attachment', size = content.length, sendBody = true }) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws/upload?access_token=test`);
        const messages = [];
        const timeout = setTimeout(() => {
            ws.terminate();
            reject(new Error('WebSocket upload test timed out'));
        }, 5000);

        ws.on('open', () => {
            ws.send(JSON.stringify({
                type: 'start',
                uploadId: `test-${Date.now()}-${Math.random().toString(16).slice(2)}`,
                kind,
                filename,
                mime,
                size,
            }));
        });
        ws.on('message', data => {
            const message = JSON.parse(data.toString('utf8'));
            messages.push(message);
            if (message.type !== 'ready') return;
            if (sendBody) ws.send(content);
            else ws.close();
        });
        ws.on('error', reject);
        ws.on('close', () => {
            clearTimeout(timeout);
            resolve(messages);
        });
    });
}

function generatedFiles(marker) {
    return fs.readdirSync(UPLOADS_DIR).filter(filename => filename.includes(marker));
}

test('WebSocket accepts octet-stream MP4 and returns canonical video MIME', async (t) => {
    const marker = `ws-mp4-${process.pid}-${Date.now()}`;
    const messages = await withUploadServer(port => uploadViaWebSocket(port, {
        filename: `${marker}.mp4`,
        mime: 'application/octet-stream',
        content: makeFtypBox(),
    }));
    const completed = messages.find(message => message.type === 'complete');
    assert.ok(completed);
    assert.equal(completed.file.mimetype, 'video/mp4');
    assert.equal(completed.file.accessToken, 'scoped-file-token');

    const files = generatedFiles(marker);
    assert.equal(files.length, 1);
    t.after(() => fs.unlinkSync(path.join(UPLOADS_DIR, files[0])));
});

test('WebSocket rejects video/mp4 metadata with a non-MP4 extension before writing', async () => {
    const marker = `ws-mov-${process.pid}-${Date.now()}`;
    const messages = await withUploadServer(port => uploadViaWebSocket(port, {
        filename: `${marker}.mov`,
        mime: 'video/mp4',
        content: makeFtypBox(),
    }));

    assert.equal(messages.some(message => message.type === 'ready'), false);
    assert.match(messages.find(message => message.type === 'error').error, /不支持的文件类型/);
    assert.deepEqual(generatedFiles(marker), []);
});

test('WebSocket rejects excluded QuickTime content and removes the partial file', async () => {
    const marker = `ws-quicktime-${process.pid}-${Date.now()}`;
    const messages = await withUploadServer(port => uploadViaWebSocket(port, {
        filename: `${marker}.mp4`,
        mime: 'video/mp4',
        content: makeFtypBox('qt  ', 'isom'),
    }));

    assert.ok(messages.find(message => message.type === 'ready'));
    assert.match(messages.find(message => message.type === 'error').error, /不支持的文件类型/);
    assert.deepEqual(generatedFiles(marker), []);
});

test('WebSocket accepts a declared 25MB attachment and rejects one byte over', async () => {
    const accepted = await withUploadServer(port => uploadViaWebSocket(port, {
        filename: 'within-limit.mp4',
        mime: 'video/mp4',
        kind: 'attachment',
        size: 25 * 1024 * 1024,
        sendBody: false,
    }));
    assert.equal(accepted.some(message => message.type === 'error'), false);
    assert.ok(accepted.find(message => message.type === 'ready'));

    const rejected = await withUploadServer(port => uploadViaWebSocket(port, {
        filename: 'over-limit.mp4',
        mime: 'video/mp4',
        kind: 'attachment',
        size: 25 * 1024 * 1024 + 1,
        sendBody: false,
    }));
    assert.equal(rejected.some(message => message.type === 'ready'), false);
    assert.match(rejected.find(message => message.type === 'error').error, /最大25MB/);
});

test('WebSocket still rejects an image one byte over 10MB', async () => {
    const marker = `ws-image-limit-${process.pid}-${Date.now()}`;
    const messages = await withUploadServer(port => uploadViaWebSocket(port, {
        filename: `${marker}.jpg`,
        mime: 'image/jpeg',
        kind: 'image',
        size: 10 * 1024 * 1024 + 1,
        sendBody: false,
    }));

    assert.equal(messages.some(message => message.type === 'ready'), false);
    assert.match(messages.find(message => message.type === 'error').error, /最大10MB/);
    assert.deepEqual(generatedFiles(marker), []);
});
