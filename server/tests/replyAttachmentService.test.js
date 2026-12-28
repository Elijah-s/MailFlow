const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
    AttachmentValidationError,
    MAX_ATTACHMENT_BYTES,
    MAX_TOTAL_ATTACHMENT_BYTES,
    closeTrustedReplyAttachments,
    resolveReplyAttachments,
} = require('../services/replyAttachmentService');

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

function uniqueName(suffix) {
    return `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}-${suffix}`;
}

function createUpload(t, suffix, content = makeFtypBox()) {
    const name = uniqueName(suffix);
    const filePath = path.join(UPLOADS_DIR, name);
    fs.writeFileSync(filePath, content);
    t.after(() => {
        try { fs.unlinkSync(filePath); } catch { /* already removed */ }
    });
    return { name, filePath };
}

function createSparseUpload(t, suffix, size) {
    const upload = createUpload(t, suffix, makeFtypBox());
    fs.truncateSync(upload.filePath, size);
    return upload;
}

async function readStream(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

function assertInvalid(fn, code = 'INVALID_ATTACHMENT') {
    assert.throws(fn, error => (
        error instanceof AttachmentValidationError
        && error.status === 400
        && error.code === code
    ));
}

test('resolves managed MP4 resources to canonical pinned streams', async (t) => {
    const upload = createUpload(t, 'clip.mp4');
    const [attachment] = resolveReplyAttachments([{
        filename: '../display.mp4',
        path: `/api/uploads/${encodeURIComponent(upload.name)}`,
        size: 999999,
        contentType: 'text/html',
    }]);

    assert.equal(attachment.filename, 'display.mp4');
    assert.equal(attachment.storedPath, `uploads/${upload.name}`);
    assert.equal(attachment.size, makeFtypBox().length);
    assert.equal(attachment.contentType, 'video/mp4');
    assert.equal('path' in attachment, false);
    assert.deepEqual(await readStream(attachment.content), makeFtypBox());
});

test('accepts the current uploads/<stored-name> client resource form', (t) => {
    const upload = createUpload(t, 'current.mp4');
    const attachments = resolveReplyAttachments([{
        filename: 'current.mp4',
        path: `uploads/${upload.name}`,
    }]);

    assert.equal(attachments.length, 1);
    closeTrustedReplyAttachments(attachments);
});

test('rejects paths outside the managed direct-child resource contract', () => {
    for (const resource of [
        '/etc/passwd',
        '../uploads/file.mp4',
        'uploads/../file.mp4',
        'uploads/nested/file.mp4',
        'https://example.com/file.mp4',
        '/api/uploads/file.mp4?access_token=secret',
        '/api/uploads/%2e%2e%2fsecret.mp4',
        '/uploads/file.mp4',
    ]) {
        assertInvalid(() => resolveReplyAttachments([{ filename: 'file.mp4', path: resource }]));
    }
});

test('rejects missing files, directories and symbolic links', (t) => {
    const missing = uniqueName('missing.mp4');
    assertInvalid(() => resolveReplyAttachments([{ filename: 'missing.mp4', path: `uploads/${missing}` }]));

    const directory = uniqueName('directory.mp4');
    const directoryPath = path.join(UPLOADS_DIR, directory);
    fs.mkdirSync(directoryPath);
    t.after(() => fs.rmdirSync(directoryPath));
    assertInvalid(() => resolveReplyAttachments([{ filename: 'directory.mp4', path: `uploads/${directory}` }]));

    const target = createUpload(t, 'target.mp4');
    const link = uniqueName('link.mp4');
    const linkPath = path.join(UPLOADS_DIR, link);
    fs.symlinkSync(target.filePath, linkPath);
    t.after(() => fs.unlinkSync(linkPath));
    assertInvalid(() => resolveReplyAttachments([{ filename: 'link.mp4', path: `uploads/${link}` }]));
});

test('rejects content and display-extension mismatches', (t) => {
    const disguised = createUpload(t, 'fake.mp4', Buffer.from('<script>alert(1)</script>'));
    assertInvalid(() => resolveReplyAttachments([{
        filename: 'fake.mp4',
        path: `uploads/${disguised.name}`,
    }]), 'UNSUPPORTED_ATTACHMENT_CONTENT');

    const valid = createUpload(t, 'valid.mp4');
    assertInvalid(() => resolveReplyAttachments([{
        filename: 'valid.mov',
        path: `uploads/${valid.name}`,
    }]), 'UNSUPPORTED_ATTACHMENT_CONTENT');
});

test('closes earlier file descriptors when a later batch item fails', (t) => {
    const valid = createUpload(t, 'first.mp4');
    let openedFd;
    const originalOpenSync = fs.openSync;
    fs.openSync = (...args) => {
        const fd = originalOpenSync(...args);
        openedFd ??= fd;
        return fd;
    };
    t.after(() => { fs.openSync = originalOpenSync; });

    assertInvalid(() => resolveReplyAttachments([
        { filename: 'first.mp4', path: `uploads/${valid.name}` },
        { filename: 'missing.mp4', path: `uploads/${uniqueName('missing.mp4')}` },
    ]));

    assert.ok(Number.isInteger(openedFd));
    assert.throws(() => fs.fstatSync(openedFd), error => error?.code === 'EBADF');
});

test('accepts a 25MB attachment and rejects one byte over the per-file limit', (t) => {
    const accepted = createSparseUpload(t, 'max.mp4', MAX_ATTACHMENT_BYTES);
    const [attachment] = resolveReplyAttachments([{
        filename: 'max.mp4',
        path: `uploads/${accepted.name}`,
    }]);
    assert.equal(attachment.size, MAX_ATTACHMENT_BYTES);
    closeTrustedReplyAttachments([attachment]);

    const rejected = createSparseUpload(t, 'over.mp4', MAX_ATTACHMENT_BYTES + 1);
    assertInvalid(() => resolveReplyAttachments([{
        filename: 'over.mp4',
        path: `uploads/${rejected.name}`,
    }]), 'INVALID_ATTACHMENT_SIZE');
});

test('rejects a batch whose total size exceeds 25MB and closes every descriptor', (t) => {
    const first = createSparseUpload(t, 'part-a.mp4', 13 * 1024 * 1024);
    const second = createSparseUpload(t, 'part-b.mp4', 13 * 1024 * 1024);
    const opened = [];
    const originalOpenSync = fs.openSync;
    fs.openSync = (...args) => {
        const fd = originalOpenSync(...args);
        opened.push(fd);
        return fd;
    };
    t.after(() => { fs.openSync = originalOpenSync; });

    assert.throws(() => resolveReplyAttachments([
        { filename: 'part-a.mp4', path: `uploads/${first.name}` },
        { filename: 'part-b.mp4', path: `uploads/${second.name}` },
    ]), error => (
        error instanceof AttachmentValidationError
        && error.status === 400
        && error.code === 'ATTACHMENTS_TOTAL_TOO_LARGE'
        && error.message === `附件总大小超过限制（每封邮件最多 ${MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024)}MB）`
    ));

    assert.equal(opened.length, 2);
    for (const fd of opened) {
        assert.throws(() => fs.fstatSync(fd), error => error?.code === 'EBADF');
    }
});

test('enforces the existing maximum attachment count', () => {
    const descriptors = Array.from({ length: 11 }, (_, index) => ({
        filename: `${index}.mp4`,
        path: `uploads/${index}.mp4`,
    }));
    assertInvalid(() => resolveReplyAttachments(descriptors), 'TOO_MANY_ATTACHMENTS');
});
