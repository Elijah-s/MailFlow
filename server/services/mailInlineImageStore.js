'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_UPLOADS_ROOT = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
const STORAGE_VERSION = 1;
const ALLOWED_EXTS = new Set(['png', 'jpg', 'gif', 'webp']);
const SHA256_RE = /^[0-9a-f]{64}$/;
const DIR_MODE = 0o750;
const FILE_MODE = 0o640;
const OPEN_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

// Bounded in-memory verified-object digest cache keyed by (sha256, ext, dev, ino, mtimeMs, size)
// so hot image serving avoids re-hashing unchanged immutable files while still detecting
// any same-size on-disk tampering immediately if inode/mtime changes or on first read.
const VERIFIED_DIGEST_CACHE_MAX = 2000;
const verifiedDigestCache = new Map();

function getDigestCacheKey(sha256, ext, stat) {
    return `${sha256}:${ext}:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
}

function markDigestVerified(key) {
    if (verifiedDigestCache.size >= VERIFIED_DIGEST_CACHE_MAX) {
        const oldestKey = verifiedDigestCache.keys().next().value;
        if (oldestKey !== undefined) verifiedDigestCache.delete(oldestKey);
    }
    verifiedDigestCache.set(key, true);
}

function isInlineImageWriteEnabled() {
    return String(process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED || '').trim().toLowerCase() === 'true';
}

function getUploadsRoot(uploadsRoot) {
    return path.resolve(uploadsRoot || process.env.MAIL_INLINE_UPLOADS_ROOT || DEFAULT_UPLOADS_ROOT);
}

function assertValidSha256AndExt(sha256, ext) {
    const cleanSha = String(sha256 || '').trim().toLowerCase();
    const cleanExt = String(ext || '').trim().toLowerCase();
    if (!SHA256_RE.test(cleanSha)) {
        throw new Error(`Invalid inline image sha256: ${sha256}`);
    }
    if (!ALLOWED_EXTS.has(cleanExt)) {
        throw new Error(`Invalid inline image extension: ${ext}`);
    }
    return { sha256: cleanSha, ext: cleanExt };
}

function buildObjectRelativePath(sha256, ext) {
    const clean = assertValidSha256AndExt(sha256, ext);
    return path.join(clean.sha256.slice(0, 2), clean.sha256.slice(2, 4), `${clean.sha256}.${clean.ext}`);
}

/**
 * Walk and validate every directory segment from `uploadsRoot` down to the shard leaf
 * (`mail-inline` -> `v1` -> `<ab>` -> `<cd>`). Rejects any symlink or non-directory
 * segment and proves every canonicalized path remains strictly inside `realpath(uploadsRoot)`.
 */
async function resolveSafeShardDirectory(uploadsRoot, sha256, { create = false } = {}) {
    const resolvedRoot = getUploadsRoot(uploadsRoot);
    let baseReal;
    try {
        const rootLstat = await fs.promises.lstat(resolvedRoot);
        if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
            const err = new Error(`Uploads root must be a real non-symlink directory: ${resolvedRoot}`);
            err.code = 'INLINE_IMAGE_INVALID_ROOT';
            throw err;
        }
        baseReal = await fs.promises.realpath(resolvedRoot);
    } catch (err) {
        if (create && err && err.code === 'ENOENT') {
            await fs.promises.mkdir(resolvedRoot, { recursive: true, mode: DIR_MODE });
            baseReal = await fs.promises.realpath(resolvedRoot);
        } else {
            throw err;
        }
    }

    const segments = ['mail-inline', `v${STORAGE_VERSION}`, sha256.slice(0, 2), sha256.slice(2, 4)];
    let current = baseReal;

    for (const seg of segments) {
        const next = path.join(current, seg);
        let stat;
        try {
            stat = await fs.promises.lstat(next);
        } catch (err) {
            if (create && err && err.code === 'ENOENT') {
                try {
                    await fs.promises.mkdir(next, { mode: DIR_MODE });
                } catch (mkdirErr) {
                    if (!mkdirErr || mkdirErr.code !== 'EEXIST') throw mkdirErr;
                }
                stat = await fs.promises.lstat(next);
            } else {
                throw err;
            }
        }

        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            const err = new Error(`Unsafe inline image directory segment (symlink or non-directory): ${next}`);
            err.code = 'INLINE_IMAGE_UNSAFE_DIR';
            throw err;
        }

        const nextReal = await fs.promises.realpath(next);
        if (!nextReal.startsWith(`${baseReal}${path.sep}`)) {
            const err = new Error(`Inline image directory escapes uploads root: ${next}`);
            err.code = 'INLINE_IMAGE_UNSAFE_DIR';
            throw err;
        }

        if (create) {
            try {
                await fs.promises.chmod(nextReal, DIR_MODE);
            } catch {
                // Ignore chmod restrictions on mounts that disallow chmod
            }
        }
        current = nextReal;
    }

    return {
        baseReal,
        parentDir: current,
    };
}

async function computeFileHandleSha256(fileHandle) {
    const hash = crypto.createHash('sha256');
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (true) {
        const { bytesRead } = await fileHandle.read(chunkBuf, 0, chunkBuf.length, position);
        if (bytesRead <= 0) break;
        hash.update(chunkBuf.subarray(0, bytesRead));
        position += bytesRead;
    }
    return hash.digest('hex');
}

async function readAllFromFileHandle(fileHandle, sizeBytes) {
    const buffer = Buffer.allocUnsafe(sizeBytes);
    let offset = 0;
    while (offset < sizeBytes) {
        const { bytesRead } = await fileHandle.read(buffer, offset, sizeBytes - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
    }
    return offset === sizeBytes ? buffer : buffer.subarray(0, offset);
}

async function fsyncDirectoryBestEffort(dirPath) {
    let handle = null;
    try {
        handle = await fs.promises.open(dirPath, 'r');
        await handle.sync();
    } catch {
        // Best-effort directory fsync
    } finally {
        if (handle) {
            await handle.close().catch(() => {});
        }
    }
}

/**
 * Open a content-addressed object ONCE with `O_NOFOLLOW` after validating the entire
 * parent shard directory chain, then fstat + optional sha256-verify directly on the
 * SAME file descriptor (eliminating stat-to-open TOCTOU races and symlink escapes).
 * Caller owns closing `fh` (or handing `fd` to a ReadStream with `autoClose: true`).
 */
async function openVerifiedObjectFd({
    sha256,
    ext,
    expectedSizeBytes,
    uploadsRoot,
    verifyHash = true,
    useDigestCache = false,
}) {
    const clean = assertValidSha256AndExt(sha256, ext);
    const relativePath = buildObjectRelativePath(clean.sha256, clean.ext).split(path.sep).join('/');
    const { parentDir } = await resolveSafeShardDirectory(uploadsRoot, clean.sha256, { create: false });
    const fullPath = path.join(parentDir, `${clean.sha256}.${clean.ext}`);

    let fh = null;
    try {
        fh = await fs.promises.open(fullPath, fs.constants.O_RDONLY | OPEN_NOFOLLOW);
        const stat = await fh.stat();
        if (!stat.isFile()) {
            const err = new Error(`Inline image object is not a regular file: ${relativePath}`);
            err.code = 'INLINE_IMAGE_INVALID_FILE';
            throw err;
        }
        if (Number.isInteger(expectedSizeBytes) && stat.size !== expectedSizeBytes) {
            const err = new Error(`Inline image size mismatch for ${relativePath}: expected=${expectedSizeBytes}, actual=${stat.size}`);
            err.code = 'INLINE_IMAGE_CORRUPT';
            throw err;
        }

        if (verifyHash) {
            const cacheKey = useDigestCache ? getDigestCacheKey(clean.sha256, clean.ext, stat) : null;
            if (!cacheKey || !verifiedDigestCache.has(cacheKey)) {
                const actualSha = await computeFileHandleSha256(fh);
                if (actualSha !== clean.sha256) {
                    const err = new Error(`Inline image sha256 mismatch for ${relativePath}`);
                    err.code = 'INLINE_IMAGE_CORRUPT';
                    throw err;
                }
                if (cacheKey) {
                    markDigestVerified(cacheKey);
                }
            }
        }

        return {
            fh,
            fd: fh.fd,
            sizeBytes: stat.size,
            sha256: clean.sha256,
            mode: stat.mode,
            fullPath,
            relativePath,
        };
    } catch (error) {
        if (fh) {
            await fh.close().catch(() => {});
        }
        if (error && error.code === 'ELOOP') {
            const err = new Error(`Inline image object is a symbolic link: ${relativePath}`);
            err.code = 'INLINE_IMAGE_INVALID_FILE';
            throw err;
        }
        throw error;
    }
}

async function writeImmutableObject(buffer, { sha256, ext, uploadsRoot } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Inline image buffer must be a non-empty Buffer');
    }

    const computedSha = crypto.createHash('sha256').update(buffer).digest('hex');
    if (sha256 && String(sha256).trim().toLowerCase() !== computedSha) {
        throw new Error(`Inline image sha256 mismatch before write: declared=${sha256}, actual=${computedSha}`);
    }

    const clean = assertValidSha256AndExt(computedSha, ext);
    const relativePath = buildObjectRelativePath(clean.sha256, clean.ext).split(path.sep).join('/');
    const { parentDir } = await resolveSafeShardDirectory(uploadsRoot, clean.sha256, { create: true });
    const fullPath = path.join(parentDir, `${clean.sha256}.${clean.ext}`);

    // Fast path: if immutable object already exists, verify integrity via O_NOFOLLOW fd before reusing
    try {
        const existing = await openVerifiedObjectFd({
            sha256: clean.sha256,
            ext: clean.ext,
            expectedSizeBytes: buffer.length,
            uploadsRoot,
            verifyHash: true,
        });
        await existing.fh.close().catch(() => {});
        return {
            sha256: clean.sha256,
            ext: clean.ext,
            sizeBytes: buffer.length,
            relativePath,
            fullPath,
            created: false,
        };
    } catch (err) {
        if (err && err.code !== 'ENOENT') {
            throw err;
        }
    }

    const tempPath = path.join(
        parentDir,
        `.tmp-${clean.sha256.slice(0, 12)}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );

    let fileHandle = null;
    try {
        fileHandle = await fs.promises.open(tempPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | OPEN_NOFOLLOW, FILE_MODE);
        await fileHandle.writeFile(buffer);
        await fileHandle.sync();
        await fileHandle.close();
        fileHandle = null;

        try {
            await fs.promises.chmod(tempPath, FILE_MODE);
        } catch {
            // Ignore chmod restrictions
        }

        let created = false;
        try {
            await fs.promises.link(tempPath, fullPath);
            created = true;
        } catch (linkErr) {
            if (linkErr && linkErr.code === 'EEXIST') {
                const winner = await openVerifiedObjectFd({
                    sha256: clean.sha256,
                    ext: clean.ext,
                    expectedSizeBytes: buffer.length,
                    uploadsRoot,
                    verifyHash: true,
                });
                await winner.fh.close().catch(() => {});
                created = false;
            } else if (linkErr && (linkErr.code === 'EXDEV' || linkErr.code === 'EPERM' || linkErr.code === 'ENOSYS')) {
                await fs.promises.rename(tempPath, fullPath);
                created = true;
            } else {
                throw linkErr;
            }
        }

        await fs.promises.unlink(tempPath).catch((unlinkErr) => {
            if (unlinkErr && unlinkErr.code !== 'ENOENT') {
                throw unlinkErr;
            }
        });

        if (created) {
            await fsyncDirectoryBestEffort(parentDir);
        }

        return {
            sha256: clean.sha256,
            ext: clean.ext,
            sizeBytes: buffer.length,
            relativePath,
            fullPath,
            created,
        };
    } catch (error) {
        if (fileHandle) {
            await fileHandle.close().catch(() => {});
        }
        await fs.promises.unlink(tempPath).catch(() => {});
        throw error;
    }
}

async function readVerifiedObject({ sha256, ext, expectedSizeBytes, uploadsRoot }) {
    const opened = await openVerifiedObjectFd({
        sha256,
        ext,
        expectedSizeBytes,
        uploadsRoot,
        verifyHash: false,
    });
    try {
        const buffer = await readAllFromFileHandle(opened.fh, opened.sizeBytes);
        const actualSha = crypto.createHash('sha256').update(buffer).digest('hex');
        if (actualSha !== opened.sha256) {
            const err = new Error(`Inline image sha256 mismatch for ${opened.relativePath}`);
            err.code = 'INLINE_IMAGE_CORRUPT';
            throw err;
        }
        return {
            buffer,
            sizeBytes: buffer.length,
            sha256: actualSha,
            fullPath: opened.fullPath,
            relativePath: opened.relativePath,
        };
    } finally {
        await opened.fh.close().catch(() => {});
    }
}

async function statVerifiedObject({ sha256, ext, expectedSizeBytes, uploadsRoot, verifyHash = true }) {
    const opened = await openVerifiedObjectFd({
        sha256,
        ext,
        expectedSizeBytes,
        uploadsRoot,
        verifyHash,
    });
    try {
        return {
            fullPath: opened.fullPath,
            relativePath: opened.relativePath,
            sizeBytes: opened.sizeBytes,
            sha256: opened.sha256,
            mode: opened.mode,
        };
    } finally {
        await opened.fh.close().catch(() => {});
    }
}

module.exports = {
    isInlineImageWriteEnabled,
    getUploadsRoot,
    buildObjectRelativePath,
    openVerifiedObjectFd,
    writeImmutableObject,
    readVerifiedObject,
    statVerifiedObject,
};
