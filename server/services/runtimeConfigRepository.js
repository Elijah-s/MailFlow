const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 可写运行时配置统一放在 server/runtime-config/ 目录下。
// 原因：生产用 docker 单文件 bind-mount 挂载这些 json 时，原子写（写临时文件 + rename 覆盖）
// 会因 "rename 覆盖挂载点 = EBUSY" 而失败。改为挂载整个目录后，rename 发生在挂载目录内部、
// 目标不再是挂载点，原子写恢复正常。
const RUNTIME_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_CONFIG) || path.join(__dirname, '../runtime-config');
const LEGACY_DIR = process.env.MAIL_TEST_ROOT || path.join(__dirname, '..');

const CONFIG_FILES = Object.freeze({
    ai: path.join(RUNTIME_DIR, 'ai-config.json'),
    announcement: path.join(RUNTIME_DIR, 'announcement.json'),
});

/**
 * 一次性把旧位置（server/<name>.json）的运行时配置迁移到新位置（server/runtime-config/<name>.json）。
 * 仅用于本地/开发平滑过渡：
 *   - 生产环境直接跳过（生产以宿主机持久化配置为准，避免用镜像默认值覆盖真实数据）。
 *   - 新路径已存在则绝不覆盖。
 *   - 旧路径不存在则不动。
 * 纯函数（路径由参数注入），便于单测。
 * @returns {boolean} 是否实际执行了复制
 */
function migrateLegacyConfig(targetPath, { legacyDir, isProduction } = {}) {
    if (isProduction) return false;
    if (fs.existsSync(targetPath)) return false;
    const legacy = path.join(legacyDir, path.basename(targetPath));
    if (path.resolve(legacy) === path.resolve(targetPath)) return false;
    if (!fs.existsSync(legacy)) return false;
    try {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.copyFileSync(legacy, targetPath);
        return true;
    } catch {
        // best effort：失败时 readJsonConfig 仍会回退到默认值
        return false;
    }
}

// 模块加载时只对真实的 CONFIG_FILES 各跑一次旧路径迁移。
for (const target of Object.values(CONFIG_FILES)) {
    migrateLegacyConfig(target, {
        legacyDir: LEGACY_DIR,
        isProduction: process.env.NODE_ENV === 'production',
    });
}

class RuntimeConfigError extends Error {
    constructor(message, code, cause = null) {
        super(message);
        this.name = 'RuntimeConfigError';
        this.code = code;
        this.cause = cause;
    }
}

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

function hashContent(content) {
    return crypto.createHash('sha256').update(String(content)).digest('hex');
}

function normalizeValue(value, normalize) {
    return typeof normalize === 'function' ? normalize(value) : value;
}

function readJsonConfig(filePath, options = {}) {
    const defaultValue = options.defaultValue === undefined ? null : options.defaultValue;

    if (!fs.existsSync(filePath)) {
        const value = normalizeValue(cloneJson(defaultValue), options.normalize);
        return {
            exists: false,
            value,
            version: null,
        };
    }

    let raw;
    try {
        raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        throw new RuntimeConfigError(`Failed to read runtime config: ${filePath}`, 'read_failed', error);
    }

    try {
        return {
            exists: true,
            value: normalizeValue(JSON.parse(raw), options.normalize),
            version: hashContent(raw),
        };
    } catch (error) {
        throw new RuntimeConfigError(`Invalid JSON runtime config: ${filePath}`, 'invalid_json', error);
    }
}

function writeJsonConfig(filePath, value, options = {}) {
    const normalized = normalizeValue(value, options.normalize);
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });

    const payload = `${JSON.stringify(normalized, null, 2)}\n`;
    const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);

    try {
        fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpPath, filePath);
    } catch (error) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
            // Best effort cleanup; original write error is more useful.
        }
        throw new RuntimeConfigError(`Failed to write runtime config: ${filePath}`, 'write_failed', error);
    }

    return {
        value: normalized,
        version: hashContent(payload),
    };
}

function updateJsonConfig(filePath, updater, options = {}) {
    if (typeof updater !== 'function') {
        throw new Error('updateJsonConfig requires updater function');
    }

    const current = readJsonConfig(filePath, options);
    if (options.expectedVersion && current.version !== options.expectedVersion) {
        throw new RuntimeConfigError('Runtime config version conflict', 'version_conflict');
    }

    const nextValue = updater(cloneJson(current.value), current);
    const written = writeJsonConfig(filePath, nextValue, options);

    return {
        ...written,
        previousVersion: current.version,
    };
}

module.exports = {
    CONFIG_FILES,
    RuntimeConfigError,
    readJsonConfig,
    writeJsonConfig,
    updateJsonConfig,
    migrateLegacyConfig,
};
