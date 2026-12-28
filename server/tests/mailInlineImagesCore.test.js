'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

const {
    MAX_CONCURRENT_IMAGE_DECODES,
    detectImageMagic,
    decodeStrictBase64,
    validateRasterImageBuffer,
    estimateRfc2045Base64Bytes,
    estimateOutboundMimeBytes,
    withDecodeSlot,
} = require('../services/mailInlineImageValidator');
const {
    buildObjectRelativePath,
    openVerifiedObjectFd,
    writeImmutableObject,
    readVerifiedObject,
    statVerifiedObject,
} = require('../services/mailInlineImageStore');
const {
    InlineImageOutboundError,
    externalizeInlineImagesInHtml,
    tokenizeHtmlForDedup,
    areDedupHtmlTokenListsEqual,
    assertCleanOutboundPayload,
} = require('../services/mailInlineImageHtml');
const { stripHtmlForTranslation } = require('../utils/htmlText');

async function makeSampleImages() {
    const png = await sharp({
        create: { width: 8, height: 6, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } },
    }).png().toBuffer();
    const jpg = await sharp({
        create: { width: 10, height: 8, channels: 3, background: { r: 40, g: 120, b: 220 } },
    }).jpeg({ quality: 85 }).toBuffer();
    const webp = await sharp({
        create: { width: 6, height: 6, channels: 4, background: { r: 40, g: 200, b: 80, alpha: 1 } },
    }).webp().toBuffer();
    const gif = await sharp({
        create: { width: 4, height: 4, channels: 4, background: { r: 255, g: 220, b: 0, alpha: 1 } },
    }).gif().toBuffer();
    return { png, jpg, webp, gif };
}

test('validateRasterImageBuffer validates real PNG, JPEG, WebP, GIF and rejects SVG/fake magic', async () => {
    const imgs = await makeSampleImages();

    const rPng = await validateRasterImageBuffer(imgs.png, { declaredMime: 'image/png' });
    assert.equal(rPng.ok, true);
    assert.equal(rPng.mimeType, 'image/png');
    assert.equal(rPng.ext, 'png');
    assert.equal(rPng.width, 8);
    assert.equal(rPng.height, 6);

    const rJpg = await validateRasterImageBuffer(imgs.jpg, { declaredMime: 'image/jpg' });
    assert.equal(rJpg.ok, true);
    assert.equal(rJpg.mimeType, 'image/jpeg');
    assert.equal(rJpg.ext, 'jpg');

    const rWebp = await validateRasterImageBuffer(imgs.webp, { declaredMime: 'image/webp' });
    assert.equal(rWebp.ok, true);
    assert.equal(rWebp.mimeType, 'image/webp');
    assert.equal(rWebp.ext, 'webp');

    const rGif = await validateRasterImageBuffer(imgs.gif, { declaredMime: 'image/gif' });
    assert.equal(rGif.ok, true);
    assert.equal(rGif.mimeType, 'image/gif');
    assert.equal(rGif.ext, 'gif');

    // SVG masquerading as PNG must fail
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.equal(detectImageMagic(svg), null);
    const rSvg = await validateRasterImageBuffer(svg, { declaredMime: 'image/png' });
    assert.equal(rSvg.ok, false);
    assert.equal(rSvg.reason, 'unsupported_or_invalid_magic_bytes');

    // Truncated PNG magic with corrupt bitstream must fail Stage 1/2
    const corruptPng = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x00, 0xde, 0xad]);
    const rCorrupt = await validateRasterImageBuffer(corruptPng, { declaredMime: 'image/png' });
    assert.equal(rCorrupt.ok, false);

    // P2-6: Declared MIME mismatch against actual magic bytes must be rejected
    const rMismatch = await validateRasterImageBuffer(imgs.png, { declaredMime: 'image/jpeg' });
    assert.equal(rMismatch.ok, false);
    assert.equal(rMismatch.reason, 'declared_magic_mime_mismatch');
});

test('validateRasterImageBuffer enforces frame count, cumulative pixel limits, semaphore concurrency=2 (even past timeout), queue bound, and timeout', async () => {
    const { png } = await makeSampleImages();

    // Frame count bomb (> 120 frames)
    const manyFramesSharp = () => ({
        metadata: async () => ({ format: 'png', width: 100, height: 100, pages: 121 }),
    });
    const rFrames = await validateRasterImageBuffer(png, { sharpImpl: manyFramesSharp });
    assert.equal(rFrames.ok, false);
    assert.equal(rFrames.reason, 'frame_count_exceeds_limit');

    // Cumulative pixel bomb (width*height*frames > 60M while single frame <= 25M and frames <= 120)
    const cumBombSharp = () => ({
        metadata: async () => ({ format: 'png', width: 2000, height: 2000, pages: 20 }), // 80M cumulative
    });
    const rCum = await validateRasterImageBuffer(png, { sharpImpl: cumBombSharp });
    assert.equal(rCum.ok, false);
    assert.equal(rCum.reason, 'cumulative_pixels_exceed_limit');

    // P1-3: Slow underlying decode that outlives timeoutMs MUST keep its slot until it truly finishes
    let trueActive = 0;
    let truePeak = 0;
    const underlyingPromises = [];
    const slowSharp = () => ({
        timeout() { return this; },
        metadata: () => {
            trueActive += 1;
            truePeak = Math.max(truePeak, trueActive);
            const p = new Promise((resolve) => {
                setTimeout(() => {
                    trueActive -= 1;
                    resolve({ format: 'png', width: 8, height: 6, pages: 1 });
                }, 90);
            });
            underlyingPromises.push(p);
            return p;
        },
    });
    const timeoutBatch = await Promise.all(
        Array.from({ length: 4 }, () => validateRasterImageBuffer(png, { sharpImpl: slowSharp, timeoutMs: 25 }))
    );
    assert.ok(timeoutBatch.every((r) => r.ok === false && r.reason === 'decode_timeout'));
    await Promise.all(underlyingPromises);
    assert.equal(truePeak, MAX_CONCURRENT_IMAGE_DECODES);

    // P1-3: Bounded wait queue rejects overflow cleanly with decode_queue_full
    const blockers = [];
    const queueResults = Array.from({ length: 4 }, () => withDecodeSlot(
        () => new Promise((resolve) => { blockers.push(resolve); }),
        { maxQueueLength: 1 },
    ).then(
        () => ({ ok: true }),
        (err) => ({ ok: false, code: err?.code }),
    ));
    await new Promise((r) => setTimeout(r, 10));
    const fourth = await queueResults[3];
    assert.equal(fourth.ok, false);
    assert.equal(fourth.code, 'IMAGE_DECODE_QUEUE_FULL');
    while (blockers.length > 0) blockers.shift()();
    await Promise.all(queueResults);
});

test('writeImmutableObject and openVerifiedObjectFd reject corrupt files, file symlinks, and parent shard dir symlinks', async (t) => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-store-test-')));
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-outside-')));
    t.after(() => {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    const { png } = await makeSampleImages();
    const expectedSha = crypto.createHash('sha256').update(png).digest('hex');

    const first = await writeImmutableObject(png, { sha256: expectedSha, ext: 'png', uploadsRoot: tmpRoot });
    assert.equal(first.created, true);
    assert.equal(first.relativePath, buildObjectRelativePath(expectedSha, 'png').split(path.sep).join('/'));

    const second = await writeImmutableObject(png, { sha256: expectedSha, ext: 'png', uploadsRoot: tmpRoot });
    assert.equal(second.created, false);

    const readBack = await readVerifiedObject({
        sha256: expectedSha,
        ext: 'png',
        expectedSizeBytes: png.length,
        uploadsRoot: tmpRoot,
    });
    assert.deepEqual(readBack.buffer, png);

    // Same-size corruption on disk must fail integrity verification
    const corrupted = Buffer.from(png);
    corrupted[corrupted.length - 1] ^= 0xff;
    fs.writeFileSync(first.fullPath, corrupted);

    await assert.rejects(
        () => statVerifiedObject({ sha256: expectedSha, ext: 'png', expectedSizeBytes: png.length, uploadsRoot: tmpRoot }),
        /sha256 mismatch/,
    );
    await assert.rejects(
        () => writeImmutableObject(png, { sha256: expectedSha, ext: 'png', uploadsRoot: tmpRoot }),
        /sha256 mismatch/,
    );

    // P1-4: Parent shard directory replaced by symlink MUST be rejected for both read and write
    const shardParent = path.join(tmpRoot, 'mail-inline', 'v1', expectedSha.slice(0, 2));
    fs.rmSync(shardParent, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, shardParent);
    await assert.rejects(
        () => writeImmutableObject(png, { sha256: expectedSha, ext: 'png', uploadsRoot: tmpRoot }),
        (err) => err.code === 'INLINE_IMAGE_UNSAFE_DIR',
    );
    await assert.rejects(
        () => openVerifiedObjectFd({ sha256: expectedSha, ext: 'png', expectedSizeBytes: png.length, uploadsRoot: tmpRoot }),
        (err) => err.code === 'INLINE_IMAGE_UNSAFE_DIR',
    );
});

test('externalizeInlineImagesInHtml preserves surrounding HTML, skips SVG, and keeps translation text identical', async (t) => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-html-test-')));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const { png, jpg } = await makeSampleImages();
    const b64PngWrapped = png.toString('base64').replace(/(.{20})/g, '$1\r\n');
    const b64Jpg = jpg.toString('base64');

    const rawHtml = [
        '<!-- keep comment -->',
        '<p>Привет &Ecy;&tcy;&ocy; <a href="https://example.com/x">link</a></p>',
        `<img alt="a" SRC="data:image/png;base64,${b64PngWrapped}" width="8" />`,
        `<img src='data:image/jpg;charset=utf-8;base64,${b64Jpg}'/>`,
        `<img src="data:image/png;base64,${png.toString('base64')}">`, // duplicate sha256 -> reuses same refId!
        '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">', // SVG stays untouched
        '<div src="data:image/png;base64,notAnImg">keep</div>',
    ].join('\n');

    const result = await externalizeInlineImagesInHtml(rawHtml, { uploadsRoot: tmpRoot });
    assert.equal(result.status, 'rewritten');
    assert.equal(result.stats.externalizedCount, 3);
    assert.equal(result.refs.length, 2); // png deduplicated to 1 ref, jpg = 1 ref
    assert.ok(result.htmlBody.includes('<!-- keep comment -->'));
    assert.ok(result.htmlBody.includes('<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">'));
    assert.ok(result.htmlBody.includes('<div src="data:image/png;base64,notAnImg">keep</div>'));
    // Preserves uppercase attribute name and single quotes
    assert.match(result.htmlBody, /SRC="\/api\/uploads\/mail-inline\/[0-9a-f-]{36}"/);
    assert.match(result.htmlBody, /src='\/api\/uploads\/mail-inline\/[0-9a-f-]{36}'/);

    // Translation / search parity (P2-06)
    assert.equal(stripHtmlForTranslation(rawHtml), stripHtmlForTranslation(result.htmlBody));

    // Structured dedup token comparison (P1-01)
    const refMap = new Map(result.refs.map((r) => [r.refId, r.sha256]));
    const rawTokens = tokenizeHtmlForDedup(rawHtml);
    const migratedTokens = tokenizeHtmlForDedup(result.htmlBody, refMap);
    assert.equal(areDedupHtmlTokenListsEqual(rawTokens, migratedTokens), true);

    // Different image with identical surrounding text MUST NOT match
    const swappedHtml = rawHtml.replace(b64Jpg, png.toString('base64'));
    assert.equal(areDedupHtmlTokenListsEqual(tokenizeHtmlForDedup(swappedHtml), migratedTokens), false);

    // Unresolved ref (missing DB row) MUST NOT match incoming raw data URI
    assert.equal(areDedupHtmlTokenListsEqual(rawTokens, tokenizeHtmlForDedup(result.htmlBody, new Map())), false);

    // Literal placeholder text collision check
    const literalA = '<p>img_src {{IMG:abc}} data</p>';
    const literalB = `<p>img_src {{IMG:abc}} data</p><img src="data:image/png;base64,${png.toString('base64')}">`;
    assert.equal(areDedupHtmlTokenListsEqual(tokenizeHtmlForDedup(literalA), tokenizeHtmlForDedup(literalB)), false);
});

test('assertCleanOutboundPayload blocks internal leaks while allowing legitimate external /uploads/ URLs', () => {
    // Allowed: external customer URL with /uploads/
    assert.doesNotThrow(() => assertCleanOutboundPayload({
        htmlBody: '<p>See <a href="https://customer.example.com/uploads/receipt.pdf?id=42">receipt</a> and <img src="cid:abc123"></p>',
        textBody: 'Receipt at https://customer.example.com/uploads/receipt.pdf?id=42',
    }));

    // Blocked cases
    const leaks = [
        { htmlBody: '<img src="/api/uploads/mail-inline/11111111-1111-4111-8111-111111111111">' },
        { htmlBody: '<img src="https://evil.example/api/uploads/mail-inline/11111111-1111-4111-8111-111111111111">' },
        { htmlBody: '<img src="/api/uploads/photo.png">' },
        { htmlBody: '<img src="/uploads/photo.png?access_token=jwt123">' },
        { htmlBody: '<div style="background:url(/uploads/secret.png)">x</div>' },
        { htmlBody: '<img data-inline-pending="1" alt="x">' },
        { textBody: 'Internal link: /api/uploads/secret.pdf' },
        { htmlBody: '<a href="http://localhost:3001/api/uploads/a.png">local</a>' },
        { htmlBody: '<!-- leak /api/uploads/secret.png?access_token=jwt999 -->' },
    ];
    for (const payload of leaks) {
        assert.throws(
            () => assertCleanOutboundPayload(payload),
            (err) => err instanceof InlineImageOutboundError
                && err.status === 400
                && err.outboundOutcome === 'rejected_before_acceptance',
        );
    }
});

test('decodeStrictBase64 and estimateOutboundMimeBytes enforce bounds accurately', () => {
    assert.equal(decodeStrictBase64('').ok, false);
    assert.equal(decodeStrictBase64('!!!not-base64!!!').ok, false);
    assert.equal(decodeStrictBase64('YWJj', { maxDecodedBytes: 2 }).ok, false);
    assert.equal(decodeStrictBase64('YWJj').buffer.toString('utf8'), 'abc');

    // 22 MiB raw binary -> ~30.1 MiB RFC 2045 base64 with CRLF wrapping
    const raw22MiB = 22 * 1024 * 1024;
    const encoded = estimateRfc2045Base64Bytes(raw22MiB);
    assert.ok(encoded > raw22MiB * 1.35);
    const total = estimateOutboundMimeBytes({
        htmlBody: '<p>Hello</p>',
        attachments: [{ sizeBytes: raw22MiB }],
    });
    assert.ok(total > encoded);
});
