const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const uploadRouter = require('../routes/upload');
const { User } = require('../models');
const authorizationService = require('../authorization/authorizationService');
const { JWT_SECRET } = require('../middleware/auth');
const {
    SCOPED_ACCESS_PURPOSES,
    issueScopedAccessToken,
} = require('../services/scopedAccessTokens');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
const AVATARS_DIR = path.join(UPLOADS_DIR, 'avatars');
const marker = `sec-${process.pid}-${Date.now()}`;
const secretName = `${marker}-secret.txt`;
const rootAvatarName = `avatar_${marker}.png`;
const avatarName = `avatar_${marker}-normal.png`;

const original = {
    findByPk: User.findByPk,
    getAuthorizationSnapshot: authorizationService.getAuthorizationSnapshot,
};
let permissionKeys = [];

test.before(() => {
    fs.mkdirSync(AVATARS_DIR, { recursive: true });
    fs.writeFileSync(path.join(UPLOADS_DIR, secretName), 'secret attachment');
    fs.writeFileSync(path.join(UPLOADS_DIR, rootAvatarName), 'root avatar');
    fs.writeFileSync(path.join(AVATARS_DIR, avatarName), 'avatar');
});

test.after(() => {
    for (const filePath of [
        path.join(UPLOADS_DIR, secretName),
        path.join(UPLOADS_DIR, rootAvatarName),
        path.join(AVATARS_DIR, avatarName),
    ]) {
        try { fs.unlinkSync(filePath); } catch { /* test file may already be absent */ }
    }
});

test.afterEach(() => {
    User.findByPk = original.findByPk;
    authorizationService.getAuthorizationSnapshot = original.getAuthorizationSnapshot;
});

function createApp() {
    return uploadRouter;
}

async function request(app, urlPath, options = {}) {
    return new Promise((resolve, reject) => {
        const req = {
            url: urlPath,
            method: options.method || 'GET',
            headers: options.headers || {},
            query: Object.fromEntries(new URL(urlPath, 'http://fixture.test').searchParams),
            body: options.body || {},
        };
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            setHeader() {},
            json(body) { resolve({ statusCode: this.statusCode, body: JSON.stringify(body) }); },
            sendFile(filename, callback) {
                resolve({ statusCode: this.statusCode, body: fs.readFileSync(filename, 'utf8') });
                if (callback) callback();
            },
        };
        // Express still matches the URL, decodes parameters and executes all
        // middleware; only the response transport is replaced with a test double.
        app.handle(req, res, error => {
            if (error) res.status(error.status || 500).json({ error: error.message });
            else reject(new Error(`No route handled ${urlPath}`));
        });
    });
}

function makeToken(userId = 7) {
    return jwt.sign({ userId, role: 'agent', department: 'support' }, JWT_SECRET, { expiresIn: '1h' });
}

function installUser(permissions) {
    permissionKeys = permissions;
    User.findByPk = async id => ({
        id: Number(id),
        username: 'agent@example.com',
        displayName: 'Agent',
        role: 'agent',
        department: 'support',
        isActive: true,
    });
    authorizationService.getAuthorizationSnapshot = async userId => ({
        state: 'ready',
        userId,
        isRoot: false,
        group: { id: '10', kind: 'support' },
        position: null,
        effectivePermissionKeys: permissionKeys,
        sources: [],
        authorizationVersion: '1',
    });
}

test('encoded separators with an avatar prefix are refused on both file routes', async () => {
    const app = createApp();
    for (const route of ['/uploads', '/download']) {
        for (const separator of ['%2F', '%5C']) {
            const response = await request(app, `${route}/avatar_..${separator}${secretName}`);
            assert.equal(response.statusCode, 400, `${route} must reject encoded separators`);
            assert.doesNotMatch(response.body, /secret attachment/);
        }
    }
});

test('normal avatars stay publicly readable through the avatar and legacy routes', async () => {
    const app = createApp();
    for (const route of [
        `/uploads/avatars/${avatarName}`,
        `/uploads/${rootAvatarName}`,
        `/download/${rootAvatarName}`,
    ]) {
        const response = await request(app, route);
        assert.equal(response.statusCode, 200, `${route} must serve a public avatar`);
    }
});

test('attachment reads require email:view for primary and scoped access', async () => {
    installUser(['email:write']);
    const app = createApp();
    const primary = await request(app, `/uploads/${secretName}`, {
        headers: { authorization: `Bearer ${makeToken()}` },
    });
    assert.equal(primary.statusCode, 403);
    assert.doesNotMatch(primary.body, /secret attachment/);

    const user = { id: 7, username: 'agent@example.com' };
    const scopedToken = issueScopedAccessToken(user, {
        purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
        resource: secretName,
    });
    const scoped = await request(app, `/uploads/${secretName}?access_token=${encodeURIComponent(scopedToken)}`);
    assert.equal(scoped.statusCode, 403);
    assert.doesNotMatch(scoped.body, /secret attachment/);
});

test('attachment reads allow users with email:view', async () => {
    installUser(['email:view']);
    const response = await request(createApp(), `/uploads/${secretName}`, {
        headers: { authorization: `Bearer ${makeToken()}` },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, 'secret attachment');
});

test('file authentication and permission checks precede existence checks on both routes', async t => {
    const exists = t.mock.method(fs, 'existsSync', () => {
        assert.fail('unauthorized requests must not check file existence');
    });
    installUser([]);
    const app = createApp();
    for (const [route, purpose] of [
        ['/uploads', SCOPED_ACCESS_PURPOSES.UPLOAD_FILE],
        ['/download', SCOPED_ACCESS_PURPOSES.DOWNLOAD_FILE],
    ]) {
        for (const filename of [secretName, `${marker}-missing.txt`]) {
            const anonymous = await request(app, `${route}/${filename}`);
            assert.equal(anonymous.statusCode, 401);
            const primary = await request(app, `${route}/${filename}`, {
                headers: { authorization: `Bearer ${makeToken()}` },
            });
            assert.equal(primary.statusCode, 403);
            const token = issueScopedAccessToken({ id: 7 }, { purpose, resource: filename });
            const scoped = await request(app, `${route}/${filename}?access_token=${encodeURIComponent(token)}`);
            assert.equal(scoped.statusCode, 403);
        }
    }
    assert.equal(exists.mock.callCount(), 0);
    exists.mock.restore();
    installUser(['email:view']);
    for (const route of ['/uploads', '/download']) {
        const response = await request(app, `${route}/${marker}-missing.txt`, {
            headers: { authorization: `Bearer ${makeToken()}` },
        });
        assert.equal(response.statusCode, 404);
    }
});

test('upload access-token issuance requires email:view', async () => {
    for (const route of ['/uploads', '/download']) {
        installUser(['email:write']);
        const denied = await request(createApp(), `${route}/${secretName}/access-token`, {
            method: 'POST',
            headers: { authorization: `Bearer ${makeToken()}` },
        });
        assert.equal(denied.statusCode, 403);

        installUser(['email:view']);
        const allowed = await request(createApp(), `${route}/${secretName}/access-token`, {
            method: 'POST',
            headers: { authorization: `Bearer ${makeToken()}` },
        });
        assert.equal(allowed.statusCode, 200);
        assert.equal(JSON.parse(allowed.body).resource, secretName);
    }
});
