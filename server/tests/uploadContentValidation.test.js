const test = require('node:test');
const assert = require('node:assert/strict');

const {
    ATTACHMENT_EXTENSIONS,
    ATTACHMENT_MIMES,
    VIDEO_MIMES,
    canonicalUploadMime,
    extensionToUploadMime,
    isAllowedAttachmentMetadata,
    mimeToUploadExtension,
    sniffUploadContent,
    validateUploadBuffer,
} = require('../utils/uploadContentValidation');

function makeFtypBox(majorBrand = 'isom', compatibleBrands = ['isom']) {
    const size = 16 + compatibleBrands.length * 4;
    const buffer = Buffer.alloc(size);
    buffer.writeUInt32BE(size, 0);
    buffer.write('ftyp', 4, 4, 'ascii');
    buffer.write(majorBrand, 8, 4, 'ascii');
    buffer.writeUInt32BE(0x200, 12);
    compatibleBrands.forEach((brand, index) => {
        buffer.write(brand, 16 + index * 4, 4, 'ascii');
    });
    return buffer;
}

test('sniffUploadContent detects common image and document signatures', () => {
    assert.deepEqual(sniffUploadContent(Buffer.from([0xff, 0xd8, 0xff, 0x00])), { type: 'image', mime: 'image/jpeg' });
    assert.deepEqual(sniffUploadContent(Buffer.from('%PDF-1.7')), { type: 'document', mime: 'application/pdf' });
    assert.deepEqual(sniffUploadContent(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00])), { type: 'document', mime: 'application/zip' });
});

test('sniffUploadContent detects mp3 and wav audio signatures', () => {
    assert.deepEqual(sniffUploadContent(Buffer.from('ID3\u0003\u0000\u0000')), { type: 'audio', mime: 'audio/mpeg' });
    assert.deepEqual(sniffUploadContent(Buffer.from('RIFF1234WAVEfmt ')), { type: 'audio', mime: 'audio/wav' });
});

test('shared attachment policy includes MP4 without allowing other video containers', () => {
    assert.deepEqual(VIDEO_MIMES, ['video/mp4']);
    assert.equal(ATTACHMENT_MIMES.includes('video/mp4'), true);
    assert.equal(ATTACHMENT_EXTENSIONS.includes('.mp4'), true);
    assert.equal(isAllowedAttachmentMetadata('video/mp4', 'clip.mp4'), true);
    assert.equal(isAllowedAttachmentMetadata('video/mp4', 'clip.mov'), false);
    assert.equal(isAllowedAttachmentMetadata('', 'clip.mp4'), true);
    assert.equal(isAllowedAttachmentMetadata('application/octet-stream', 'clip.mp4'), true);
    assert.equal(isAllowedAttachmentMetadata('video/quicktime', 'clip.mov'), false);
    assert.equal(isAllowedAttachmentMetadata('video/webm', 'clip.webm'), false);
    assert.equal(extensionToUploadMime('.mp4'), 'video/mp4');
    assert.equal(mimeToUploadExtension('video/mp4'), '.mp4');
});

test('canonical upload MIME preserves validated Office document semantics', () => {
    assert.equal(canonicalUploadMime('application/zip', 'report.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(canonicalUploadMime('application/zip', 'report.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(canonicalUploadMime('application/ole', 'report.doc'), 'application/msword');
    assert.equal(canonicalUploadMime('application/ole', 'report.xls'), 'application/vnd.ms-excel');
    assert.equal(canonicalUploadMime('video/mp4', 'clip.mp4'), 'video/mp4');
});

test('sniffUploadContent recognizes reviewed MP4 brands', () => {
    for (const majorBrand of ['isom', 'mp41', 'mp42']) {
        assert.deepEqual(sniffUploadContent(makeFtypBox(majorBrand)), {
            type: 'video',
            mime: 'video/mp4',
        });
    }
});

test('sniffUploadContent rejects excluded major brands before compatible MP4 brands', () => {
    assert.deepEqual(sniffUploadContent(makeFtypBox('qt  ', ['isom'])), { type: 'unknown', mime: '' });
    assert.deepEqual(sniffUploadContent(makeFtypBox('M4A ', ['isom'])), { type: 'unknown', mime: '' });
});

test('sniffUploadContent rejects malformed or truncated ftyp boxes', () => {
    const oversized = makeFtypBox('isom');
    oversized.writeUInt32BE(oversized.length + 4, 0);
    assert.deepEqual(sniffUploadContent(oversized), { type: 'unknown', mime: '' });

    const misaligned = makeFtypBox('isom');
    misaligned.writeUInt32BE(18, 0);
    assert.deepEqual(sniffUploadContent(misaligned), { type: 'unknown', mime: '' });

    assert.deepEqual(sniffUploadContent(Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70])), {
        type: 'unknown',
        mime: '',
    });
});

test('validateUploadBuffer accepts MP4 content with compatible browser MIME values', () => {
    const payload = makeFtypBox('isom', ['mp42']);
    for (const mimetype of ['video/mp4', '', 'application/octet-stream']) {
        const result = validateUploadBuffer(payload, {
            filename: 'clip.mp4',
            mimetype,
            kind: 'attachment',
        });
        assert.equal(result.ok, true);
        assert.deepEqual(result.detected, { type: 'video', mime: 'video/mp4' });
    }
});

test('validateUploadBuffer rejects MP4 content with unsupported extension or disguised content', () => {
    assert.equal(validateUploadBuffer(makeFtypBox('isom'), {
        filename: 'clip.mov',
        mimetype: 'video/mp4',
        kind: 'attachment',
    }).ok, false);

    assert.equal(validateUploadBuffer(Buffer.from('<script>alert(1)</script>'), {
        filename: 'clip.mp4',
        mimetype: 'video/mp4',
        kind: 'attachment',
    }).ok, false);
});

test('validateUploadBuffer rejects disguised image content', () => {
    const htmlPayload = Buffer.from('<script>alert(1)</script>');
    const result = validateUploadBuffer(htmlPayload, {
        filename: 'photo.png',
        mimetype: 'image/png',
        kind: 'image',
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, '不支持的图片类型。仅支持：JPG/PNG/GIF/WebP');
});

test('validateUploadBuffer accepts zip based Office documents only with matching extension', () => {
    const zipPayload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);

    assert.equal(validateUploadBuffer(zipPayload, {
        filename: 'report.docx',
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        kind: 'attachment',
    }).ok, true);

    assert.equal(validateUploadBuffer(zipPayload, {
        filename: 'archive.zip',
        mimetype: 'application/zip',
        kind: 'attachment',
    }).ok, false);
});

test('validateUploadBuffer accepts supported audio attachments by signature and extension', () => {
    assert.equal(validateUploadBuffer(Buffer.from('ID3\u0003\u0000\u0000'), {
        filename: 'voice.mp3',
        mimetype: 'audio/mpeg',
        kind: 'attachment',
    }).ok, true);

    assert.equal(validateUploadBuffer(Buffer.from('RIFF1234WAVEfmt '), {
        filename: 'voice.wav',
        mimetype: 'audio/wav',
        kind: 'attachment',
    }).ok, true);
});

test('validateUploadBuffer rejects disguised audio attachments', () => {
    const result = validateUploadBuffer(Buffer.from('<script>alert(1)</script>'), {
        filename: 'voice.mp3',
        mimetype: 'audio/mpeg',
        kind: 'attachment',
    });

    assert.equal(result.ok, false);
});

test('validateUploadBuffer rejects binary payload disguised as text', () => {
    const binaryPayload = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    const result = validateUploadBuffer(binaryPayload, {
        filename: 'note.txt',
        mimetype: 'text/plain',
        kind: 'attachment',
    });

    assert.equal(result.ok, false);
});
