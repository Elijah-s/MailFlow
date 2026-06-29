const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    CONFIG_FILES,
    RuntimeConfigError,
    readJsonConfig,
    writeJsonConfig,
    updateJsonConfig,
    migrateLegacyConfig,
} = require('../services/runtimeConfigRepository');

function makeTempFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-'));
    return {
        dir,
        filePath: path.join(dir, 'config.json'),
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
}

test('readJsonConfig returns normalized defaults for missing files without writing', () => {
    const temp = makeTempFile();
    try {
        const result = readJsonConfig(temp.filePath, {
            defaultValue: { enabled: false },
            normalize: value => ({ ...value, normalized: true }),
        });

        assert.equal(result.exists, false);
        assert.equal(result.version, null);
        assert.deepEqual(result.value, { enabled: false, normalized: true });
        assert.equal(fs.existsSync(temp.filePath), false);
    } finally {
        temp.cleanup();
    }
});

test('writeJsonConfig writes atomically readable JSON', () => {
    const temp = makeTempFile();
    try {
        const result = writeJsonConfig(temp.filePath, { b: 2, a: 1 });

        assert.ok(result.version);
        assert.deepEqual(JSON.parse(fs.readFileSync(temp.filePath, 'utf8')), { b: 2, a: 1 });
        assert.equal(fs.readdirSync(temp.dir).some(name => name.endsWith('.tmp')), false);
    } finally {
        temp.cleanup();
    }
});

test('updateJsonConfig rejects stale expected versions', () => {
    const temp = makeTempFile();
    try {
        const first = writeJsonConfig(temp.filePath, { count: 1 });

        writeJsonConfig(temp.filePath, { count: 2 });

        assert.throws(
            () => updateJsonConfig(temp.filePath, value => value, {
                defaultValue: { count: 0 },
                expectedVersion: first.version,
            }),
            error => error instanceof RuntimeConfigError && error.code === 'version_conflict'
        );
    } finally {
        temp.cleanup();
    }
});

test('readJsonConfig fails loudly on invalid JSON instead of returning defaults', () => {
    const temp = makeTempFile();
    try {
        fs.writeFileSync(temp.filePath, '{ invalid json', 'utf8');

        assert.throws(
            () => readJsonConfig(temp.filePath, { defaultValue: { enabled: false } }),
            error => error instanceof RuntimeConfigError && error.code === 'invalid_json'
        );
    } finally {
        temp.cleanup();
    }
});

test('CONFIG_FILES point into the runtime-config directory with expected basenames', () => {
    for (const [key, expectedBase] of [
        ['ai', 'ai-config.json'],
        ['announcement', 'announcement.json'],
        ['autoReply', 'auto-reply-config.json'],
    ]) {
        const filePath = CONFIG_FILES[key];
        assert.equal(path.basename(filePath), expectedBase, `${key} basename`);
        assert.equal(path.basename(path.dirname(filePath)), 'runtime-config', `${key} parent dir`);
    }
});

test('migrateLegacyConfig seeds new path from legacy file when missing (non-production)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-migrate-'));
    try {
        const legacyDir = path.join(dir, 'server');
        const targetDir = path.join(legacyDir, 'runtime-config');
        fs.mkdirSync(legacyDir, { recursive: true });
        const legacyPath = path.join(legacyDir, 'ai-config.json');
        const targetPath = path.join(targetDir, 'ai-config.json');
        fs.writeFileSync(legacyPath, '{"seeded":true}\n', 'utf8');

        const copied = migrateLegacyConfig(targetPath, { legacyDir, isProduction: false });

        assert.equal(copied, true);
        assert.equal(fs.readFileSync(targetPath, 'utf8'), fs.readFileSync(legacyPath, 'utf8'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('migrateLegacyConfig never overwrites an existing new-path file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-migrate-'));
    try {
        const legacyDir = path.join(dir, 'server');
        const targetDir = path.join(legacyDir, 'runtime-config');
        fs.mkdirSync(targetDir, { recursive: true });
        const legacyPath = path.join(legacyDir, 'ai-config.json');
        const targetPath = path.join(targetDir, 'ai-config.json');
        fs.writeFileSync(legacyPath, '{"legacy":true}\n', 'utf8');
        fs.writeFileSync(targetPath, '{"current":true}\n', 'utf8');

        const copied = migrateLegacyConfig(targetPath, { legacyDir, isProduction: false });

        assert.equal(copied, false);
        assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, 'utf8')), { current: true });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('migrateLegacyConfig returns false when legacy file is absent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-migrate-'));
    try {
        const legacyDir = path.join(dir, 'server');
        const targetDir = path.join(legacyDir, 'runtime-config');
        fs.mkdirSync(legacyDir, { recursive: true });
        const targetPath = path.join(targetDir, 'ai-config.json');

        const copied = migrateLegacyConfig(targetPath, { legacyDir, isProduction: false });

        assert.equal(copied, false);
        assert.equal(fs.existsSync(targetPath), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('migrateLegacyConfig skips entirely in production even when legacy exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-migrate-'));
    try {
        const legacyDir = path.join(dir, 'server');
        const targetDir = path.join(legacyDir, 'runtime-config');
        fs.mkdirSync(legacyDir, { recursive: true });
        const legacyPath = path.join(legacyDir, 'ai-config.json');
        const targetPath = path.join(targetDir, 'ai-config.json');
        fs.writeFileSync(legacyPath, '{"legacy":true}\n', 'utf8');

        const copied = migrateLegacyConfig(targetPath, { legacyDir, isProduction: true });

        assert.equal(copied, false);
        assert.equal(fs.existsSync(targetPath), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
