const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const uploadRouter = require('../routes/upload');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');

function makeFtypBox() {
    const buffer = Buffer.alloc(20);
    buffer.writeUInt32BE(20, 0);
    buffer.write('ftyp', 4, 4, 'ascii');
    buffer.write('isom', 8, 4, 'ascii');
    buffer.writeUInt32BE(0x200, 12);
    buffer.write('mp42', 16, 4, 'ascii');
    return buffer;
}

function buildMultipartBody(boundary, files) {
    const chunks = [];
    for (const file of files) {
        chunks.push(Buffer.from(
            `--${boundary}\r\n`
            + `Content-Disposition: form-data; name="files"; filename="${file.filename}"\r\n`
            + `Content-Type: ${file.contentType}\r\n\r\n`
        ));
        chunks.push(file.content);
        chunks.push(Buffer.from('\r\n'));
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return Buffer.concat(chunks);
}

function findRouteHandler(routePath) {
    const layer = uploadRouter.stack.find(entry => entry.route?.path === routePath);
    assert.ok(layer, `route ${routePath} should exist`);
    return layer.route.stack.at(-1).handle;
}

async function requestAttachments(files) {
    const boundary = `----mailflow-${Date.now()}-${Math.random()}`;
    const body = buildMultipartBody(boundary, files);
    return requestRoute('/upload/attachments', body, {
        'content-type': `multipart/form-data; boundary=${boundary}`,
    });
}

async function requestRoute(routePath, body, headers = {}) {
    const app = express();
    app.use((req, res, next) => {
        req.user = { id: 1, username: 'upload-test' };
        next();
    });
    app.post('/test', findRouteHandler(routePath));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
        return await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: server.address().port,
                path: '/test',
                method: 'POST',
                headers: {
                    'content-length': body.length,
                    connection: 'close',
                    ...headers,
                },
            }, res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => resolve({
                    status: res.statusCode,
                    body: Buffer.concat(chunks).toString('utf8'),
                }));
            });
            req.on('error', reject);
            req.end(body);
        });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

function findGeneratedUploads(marker) {
    return fs.readdirSync(UPLOADS_DIR).filter(filename => filename.includes(marker));
}

function removeResponseUploads(response) {
    let payload;
    try { payload = JSON.parse(response.body); } catch { return; }
    const urls = [payload?.url, ...(payload?.files || []).map(file => file?.url)].filter(Boolean);
    for (const url of urls) {
        const filePath = path.join(UPLOADS_DIR, path.basename(url));
        try { fs.unlinkSync(filePath); } catch { /* test upload may already be absent */ }
    }
}

test('raw image route accepts a valid JPEG without a validation initialization error', async (t) => {
    const marker = `raw-image-${process.pid}-${Date.now()}.jpg`;
    const response = await requestRoute('/upload/image/raw', Buffer.from([0xff, 0xd8, 0xff, 0x00]), {
        'content-type': 'image/jpeg',
        'x-file-name': encodeURIComponent(marker),
    });
    t.after(() => removeResponseUploads(response));

    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body);
    assert.equal(payload.mimetype, 'image/jpeg');
});

test('raw attachment route accepts MP4 octet-stream and returns canonical video MIME', async (t) => {
    const marker = `raw-mp4-${process.pid}-${Date.now()}.mp4`;
    const response = await requestRoute('/upload/attachment/raw', makeFtypBox(), {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(marker),
    });
    t.after(() => removeResponseUploads(response));

    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body);
    assert.equal(payload.files[0].mimetype, 'video/mp4');
});

test('raw attachment route preserves canonical DOCX MIME after ZIP sniffing', async (t) => {
    const marker = `raw-docx-${process.pid}-${Date.now()}.docx`;
    const response = await requestRoute('/upload/attachment/raw', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]), {
        'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'x-file-name': encodeURIComponent(marker),
    });
    t.after(() => removeResponseUploads(response));

    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body);
    assert.equal(
        payload.files[0].mimetype,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
});

test('multipart route accepts MP4 and returns canonical video MIME', async (t) => {
    const marker = `multipart-mp4-${process.pid}-${Date.now()}.mp4`;
    const response = await requestAttachments([{
        filename: marker,
        contentType: 'application/octet-stream',
        content: makeFtypBox(),
    }]);
    t.after(() => removeResponseUploads(response));

    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body);
    assert.equal(payload.files[0].mimetype, 'video/mp4');
});

test('multipart cleanup removes an earlier MP4 when a later file is rejected', async () => {
    const marker = `cleanup-${process.pid}-${Date.now()}`;
    const response = await requestAttachments([
        {
            filename: `${marker}.mp4`,
            contentType: 'video/mp4',
            content: makeFtypBox(),
        },
        {
            filename: `${marker}.exe`,
            contentType: 'application/x-msdownload',
            content: Buffer.from('not allowed'),
        },
    ]);

    assert.equal(response.status, 400);
    assert.match(response.body, /不支持的文件类型/);
    assert.deepEqual(findGeneratedUploads(marker), []);
});

test('raw image route still rejects a body one byte over 10MB', async () => {
    const response = await requestRoute('/upload/image/raw', Buffer.alloc(10 * 1024 * 1024 + 1), {
        'content-type': 'image/jpeg',
        'x-file-name': encodeURIComponent('over-limit.jpg'),
    });

    assert.equal(response.status, 413);
    assert.match(response.body, /文件大小超过限制 \(最大10MB\)/);
});

test('multipart attachments above the 10MB image limit are no longer rejected for size', async () => {
    const marker = `above-image-limit-${process.pid}-${Date.now()}`;
    const response = await requestAttachments([{
        filename: `${marker}.mp4`,
        contentType: 'video/mp4',
        content: Buffer.alloc(10 * 1024 * 1024 + 1),
    }]);

    assert.equal(response.status, 400);
    assert.match(response.body, /不支持的文件类型/);
    assert.doesNotMatch(response.body, /文件大小超过限制/);
    assert.deepEqual(findGeneratedUploads(marker), []);
});

test('raw attachment route rejects a body one byte over 25MB', async () => {
    const response = await requestRoute('/upload/attachment/raw', Buffer.alloc(25 * 1024 * 1024 + 1), {
        'content-type': 'video/mp4',
        'x-file-name': encodeURIComponent('over-limit.mp4'),
    });

    assert.equal(response.status, 413);
    assert.match(response.body, /文件大小超过限制 \(最大25MB\)/);
});
