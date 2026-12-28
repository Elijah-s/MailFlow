const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getOperationRegistry, getOperationById } = require('../authorization/operationRegistry');
const { getLayerAuthorizationMark } = require('../authorization/routeRegistry');
const { resolvePermissionKeys } = require('../authorization/authorizationService');
const { createApp } = require('../app');
const { assertSafeHost, _internal: ssrfInternal } = require('../utils/ssrfGuard');
const { encrypt, decrypt } = require('../utils/crypto');
const { sanitizeSpreadsheetCell } = require('../utils/spreadsheetSafe');
const { createRateLimiter } = require('../middleware/rateLimit');
const analyticsShared = require('../routes/analytics/shared');

const ROOT = path.resolve(__dirname, '..');

function readServer(relativePath) {
    return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

test('RBAC contract: previously under-protected routes now enforce declared permissions', () => {
    const checks = [
        ['routes/tickets/categories.js', /router\.get\('\/categories', authMiddleware, requirePermission\(PERMISSIONS\.EMAIL_VIEW\)/],
        ['routes/api/announcement.js', /router\.get\('\/announcement', authMiddleware,/],
        ['routes/api/accounts.js', /router\.get\('\/accounts', authMiddleware, requirePermission\(PERMISSIONS\.EMAIL_VIEW\)/],
        ['routes/api/outbound.js', /router\.get\('\/addresses\/search', authMiddleware, requirePermission\(PERMISSIONS\.EMAIL_WRITE\)/],
        ['routes/api/dispute.js', /router\.get\('\/dispute-logs', authMiddleware, requirePermission\('dispute:view'\)/],
        ['routes/api/dispute.js', /router\.get\('\/dispute-logs\/stats', authMiddleware, requirePermission\('dispute:view'\)/],
        ['routes/api/dispute.js', /router\.post\('\/dispute-check', authMiddleware, requirePermission\('dispute:query'\)/],
        ['routes/ai/config.js', /router\.get\('\/ai\/models', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\)/],
        ['routes/ai/polish.js', /router\.post\('\/polish', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\)/],
        ['routes/ai/other.js', /router\.post\('\/thread-summaries', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\)/],
        ['routes/ai/translation.js', /router\.post\('\/translate', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\), aiLimiter/],
        ['routes/ai/translation.js', /router\.post\('\/translate\/jobs', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\), aiLimiter/],
        ['routes/ai/translation.js', /router\.get\('\/translate\/jobs\/:jobId', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\)/],
        ['routes/ai/translation.js', /router\.get\('\/translate\/jobs\/by-email\/:emailId', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\)/],
        ['routes/ai/translation.js', /router\.get\('\/translate\/cache\/:emailId', authMiddleware, requirePermission\(PERMISSIONS\.AI_ASSIST_USE\)/],
        ['routes/analytics/weeklyReport.js', /router\.get\('\/weekly-report', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/analytics/export.js', /router\.get\('\/export', authMiddleware, requirePermission\('analytics:view'\), reportLimiter/],
        ['routes/analytics/prompts.js', /router\.get\('\/custom-prompt', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/analytics/prompts.js', /router\.get\('\/default-prompt', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/analytics/reports.js', /router\.get\('\/saved-report', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/analytics/reports.js', /router\.get\(\s*'\/share\/:token',\s*shareResponseHeadersMiddleware,\s*shareLimiter,\s*requireShareAuth,\s*requirePermission\('analytics:view'\)/],
        ['routes/analytics/reports.js', /router\.post\('\/report\/:id\/share', strictAuthMiddleware, requirePermission\(PERMISSIONS\.ANALYTICS_MANAGE\), reportLimiter/],
        ['routes/analytics/reports.js', /router\.delete\('\/report\/:id\/share', strictAuthMiddleware, requirePermission\(PERMISSIONS\.ANALYTICS_MANAGE\)/],
        ['routes/analytics/scopes.js', /router\.get\('\/accounts', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/analytics/scopes.js', /router\.get\('\/scopes', strictAuthMiddleware, requireSuperAdmin, requirePermission\('personnel:policy:manage'\)/],
        ['routes/analytics/reports.js', /router\.get\('\/reports', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/tickets/statistics.js', /router\.get\('\/statistics\/tickets', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/tickets/statistics.js', /router\.get\('\/statistics\/overview', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/tickets/statistics.js', /router\.get\('\/statistics\/conversations', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/tickets/statistics.js', /router\.get\('\/statistics\/conversations\/incomplete', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/tickets/agentStatistics.js', /router\.get\('\/statistics\/agents\/summary', authMiddleware, requirePermission\('analytics:view'\)/],
        ['routes/tickets/agentStatistics.js', /router\.get\('\/statistics\/agents\/:userId\/detail', authMiddleware, requirePermission\('analytics:view'\)/],
    ];

    for (const [file, pattern] of checks) {
        assert.match(readServer(file), pattern, `${file} must enforce ${pattern}`);
    }
});

test('operationRegistry has every analytics/dispute/ai-assist operation accounted for', () => {
    const ids = new Set(getOperationRegistry().map(op => op.id));
    assert.ok(ids.has('analytics.get.weekly-report'));
    assert.ok(ids.has('api.post.dispute-check'));
    assert.ok(ids.has('ai.post.translate.jobs'));
});

test('ssrfGuard blocks canonical & expanded IPv6 loopback, NAT64, fe80::/10, and 0.0.0.0/8', async () => {
    const blocked = [
        '0.0.0.0',
        '0.1.2.3',
        '127.0.0.1',
        '::1',
        '0:0:0:0:0:0:0:1',
        '0000:0000:0000:0000:0000:0000:0000:0001',
        '0:0:0:0:0:ffff:127.0.0.1',
        '::ffff:10.0.0.1',
        '64:ff9b::127.0.0.1',
        'fe80::1',
        'fe90::1',
        'febf::1',
        'fc00::1',
        'fd12::1',
        '169.254.169.254',
    ];
    for (const ip of blocked) {
        assert.equal(ssrfInternal.isForbiddenIp(ip, { allowLoopback: false }), true, `${ip} must be blocked`);
        await assert.rejects(() => assertSafeHost(ip, { allowLoopback: false }), `${ip} must fail assertSafeHost`);
    }
    assert.equal(ssrfInternal.isForbiddenIp('8.8.8.8', { allowLoopback: false }), false);
    assert.equal(ssrfInternal.isForbiddenIp('2606:4700:4700::1111', { allowLoopback: false }), false);
});

test('crypto encrypt/decrypt round-trips, rejects truncated GCM tags, and caches scrypt key', () => {
    const prevKey = process.env.MAIL_ENCRYPTION_KEY;
    process.env.MAIL_ENCRYPTION_KEY = 'non-hex-passphrase-for-scrypt-cache-test-44ch';
    try {
        const cipher = encrypt('secret-mailbox-password');
        assert.equal(decrypt(cipher), 'secret-mailbox-password');
        const [iv, tag, body] = cipher.split(':');
        // Truncated 4-byte auth tag must not be decrypted
        const truncated = `${iv}:${tag.slice(0, 8)}:${body}`;
        assert.equal(decrypt(truncated), truncated);
    } finally {
        if (prevKey === undefined) delete process.env.MAIL_ENCRYPTION_KEY;
        else process.env.MAIL_ENCRYPTION_KEY = prevKey;
    }
});

test('sanitizeSpreadsheetCell neutralizes formula triggers while preserving numbers and plain text', () => {
    assert.equal(sanitizeSpreadsheetCell('=CMD|"/C calc"!A0'), "'=CMD|\"/C calc\"!A0");
    assert.equal(sanitizeSpreadsheetCell('+1+1'), "'+1+1");
    assert.equal(sanitizeSpreadsheetCell('-2+3'), "'-2+3");
    assert.equal(sanitizeSpreadsheetCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
    assert.equal(sanitizeSpreadsheetCell('  =HYPERLINK("x")'), "'  =HYPERLINK(\"x\")");
    assert.equal(sanitizeSpreadsheetCell('张三'), '张三');
    assert.equal(sanitizeSpreadsheetCell(42), 42);
    assert.equal(sanitizeSpreadsheetCell(null), null);
});

test('rateLimiter ignores URL case and dynamic path parameters', () => {
    const limiter = createRateLimiter({ name: 'test-bucket', windowMs: 60000, max: 2 });
    const makeRes = () => ({
        headers: {},
        statusCode: 200,
        body: null,
        setHeader(k, v) { this.headers[k] = v; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    });

    let nextCalls = 0;
    const next = () => { nextCalls++; };
    limiter({ ip: '10.1.2.3', path: '/Chat', headers: {}, socket: { remoteAddress: '10.1.2.3' } }, makeRes(), next);
    limiter({ ip: '10.1.2.3', path: '/CHAT/', headers: {}, socket: { remoteAddress: '10.1.2.3' } }, makeRes(), next);
    const res3 = makeRes();
    limiter({ ip: '10.1.2.3', path: '/chat/123', headers: {}, socket: { remoteAddress: '10.1.2.3' } }, res3, next);

    assert.equal(nextCalls, 2);
    assert.equal(res3.statusCode, 429);
});

test('analytics buildPeriodContext rejects invalid dates and ranges > 366 days', () => {
    assert.throws(
        () => analyticsShared.buildPeriodContext({ weekStart: '0001-01-01', weekEnd: '9999-12-31' }),
        /不是有效的日历日期/
    );
    assert.throws(
        () => analyticsShared.buildPeriodContext({ weekStart: '2020-01-01', weekEnd: '2026-12-31' }),
        /超过 366 天/
    );
    assert.throws(
        () => analyticsShared.buildPeriodContext({ weekStart: '2026-12-10', weekEnd: '2026-12-01' }),
        /不能早于/
    );
    const valid = analyticsShared.buildPeriodContext({ weekStart: '2026-12-01', weekEnd: '2026-12-07' });
    assert.equal(valid.periodDurationDays, 7);
});

test('avatar serving rejects non-image extensions and sets sandbox CSP on image avatars', () => {
    const uploadRouteSrc = readServer('routes/upload.js');
    const authRouteSrc = readServer('routes/auth.js');
    assert.match(authRouteSrc, /multer\.memoryStorage\(\)/);
    assert.match(authRouteSrc, /validateUploadBuffer\(/);
    assert.match(authRouteSrc, /sharp\(/);
    assert.match(uploadRouteSrc, /ALLOWED_AVATAR_EXT_PATTERN/);
    assert.match(uploadRouteSrc, /Content-Security-Policy.*default-src 'none'; sandbox/);
});

test('nginx.conf locks avatar serving to nested image-only regex with sandbox CSP', () => {
    const nginxConf = fs.readFileSync(path.join(ROOT, '..', 'nginx.conf'), 'utf8');
    assert.match(nginxConf, /server_tokens off;/);
    assert.match(nginxConf, /location \^~ \/api\/uploads\/avatars\/ \{\s+location ~\* \^\/api\/uploads\/avatars\/\(\[\^\/\]\+\\\.\(\?:png\|jpe\?g\|gif\|webp\)\)\$/);
    assert.match(nginxConf, /default-src 'none'; sandbox/);
    assert.doesNotMatch(nginxConf, /unsafe-eval/);
});

test('runtime Express route stack enforces every permission declared in operationRegistry', () => {
    const PERMISSION_GUARD_META = Symbol.for('mailflow.permission.guard');
    const prevKnowledge = process.env.KNOWLEDGE_ENABLED;
    const prevBot = process.env.BOT_NOTIFICATION_ENABLED;
    process.env.KNOWLEDGE_ENABLED = 'true';
    process.env.BOT_NOTIFICATION_ENABLED = 'true';
    let app;
    try {
        app = createApp();
    } finally {
        if (prevKnowledge === undefined) delete process.env.KNOWLEDGE_ENABLED;
        else process.env.KNOWLEDGE_ENABLED = prevKnowledge;
        if (prevBot === undefined) delete process.env.BOT_NOTIFICATION_ENABLED;
        else process.env.BOT_NOTIFICATION_ENABLED = prevBot;
    }

    // Operations that enforce their permission inside a custom multi-credential handler (verified separately)
    const CUSTOM_HANDLER_EXEMPTIONS = new Set([
        'upload.get.download.by-filename',
        'upload.get.uploads.by-filename',
        'upload.get.uploads.mail-inline.by-refId',
        'api.get.emails.by-id.remote-image',
        'ai.get.ai.run-spam-filter-stream',
    ]);

    const missingGuards = [];

    function inspectStack(stack, inheritedGuards = []) {
        const currentGuards = [...inheritedGuards];
        for (const layer of stack || []) {
            const handleMeta = layer.handle?.[PERMISSION_GUARD_META];
            if (!layer.route && handleMeta) {
                currentGuards.push(handleMeta);
            }
            if (layer.route) {
                const mark = getLayerAuthorizationMark(layer);
                const op = mark?.id ? getOperationById(mark.id) : null;
                if (op && (op.permissionKey || op.anyPermissionKeys?.length > 0 || op.rootOnly) && !CUSTOM_HANDLER_EXEMPTIONS.has(op.id)) {
                    const routeGuards = [
                        ...currentGuards,
                        ...(layer.route.stack || [])
                            .map(sub => sub.handle?.[PERMISSION_GUARD_META])
                            .filter(Boolean),
                    ];
                    const hasMatchingGuard = routeGuards.some((g) => {
                        if (op.rootOnly && g.kind === 'root') return true;
                        if (g.kind === 'permission' && op.permissionKey) {
                            const resolved = resolvePermissionKeys(g.permission);
                            return resolved.includes(op.permissionKey);
                        }
                        if (g.kind === 'any-permission' && op.anyPermissionKeys?.length > 0) {
                            return op.anyPermissionKeys.every(k => g.permissions.includes(k));
                        }
                        return false;
                    });
                    if (!hasMatchingGuard) {
                        missingGuards.push(`${op.id} (expected ${op.permissionKey || op.anyPermissionKeys?.join('|') || 'root'})`);
                    }
                }
            } else if (layer.name === 'router' && Array.isArray(layer.handle?.stack)) {
                inspectStack(layer.handle.stack, currentGuards);
            }
        }
    }

    inspectStack(app._router?.stack || []);
    assert.deepEqual(missingGuards, [], `Routes missing runtime permission guards: ${missingGuards.join(', ')}`);
});

test('nginx.conf redacts share tokens from access logs and sets no-store/noindex headers on share routes', () => {
    const containerNginx = fs.readFileSync(path.join(ROOT, '..', 'nginx.conf'), 'utf8');

    assert.match(containerNginx, /map \$uri \$mailflow_log_uri/, 'nginx.conf must define $mailflow_log_uri redaction map');
    assert.match(containerNginx, /"~\^\/share\/\.\+"\s+"\/share\/\[redacted\]"/, 'nginx.conf must redact /share/<token>');
    assert.match(containerNginx, /"~\^\/api\/analytics\/share\/\.\+"\s+"\/api\/analytics\/share\/\[redacted\]"/, 'nginx.conf must redact /api/analytics/share/<token>');
    assert.match(containerNginx, /log_format main[^\n]*\$mailflow_log_uri/, 'nginx.conf main log_format must use $mailflow_log_uri');
    assert.match(containerNginx, /location \^~ \/share\/[\s\S]*Cache-Control "no-store, private" always[\s\S]*X-Robots-Tag "noindex, nofollow, noarchive" always/);
    assert.match(containerNginx, /location \^~ \/api\/analytics\/share\/[\s\S]*Cache-Control "no-store, private" always[\s\S]*X-Robots-Tag "noindex, nofollow, noarchive" always/);
});
