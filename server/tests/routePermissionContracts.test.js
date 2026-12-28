const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getOperationById } = require('../authorization/operationRegistry');

const ROOT = path.resolve(__dirname, '..');

function readServerFile(relativePath) {
    return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function readApiSurface() {
    const apiDir = path.join(ROOT, 'routes/api');
    const modules = fs.readdirSync(apiDir)
        .filter(file => file.endsWith('.js'))
        .sort()
        .map(file => readServerFile(path.join('routes/api', file)));
    return [readServerFile('routes/api.js'), ...modules].join('\n');
}

function readTicketsSurface() {
    const ticketsDir = path.join(ROOT, 'routes/tickets');
    const modules = fs.readdirSync(ticketsDir)
        .filter(file => file.endsWith('.js'))
        .sort()
        .map(file => readServerFile(path.join('routes/tickets', file)));
    return [readServerFile('routes/tickets.js'), ...modules].join('\n');
}

test('mail account, sync, category, and external API routes use concrete authorization keys', () => {
    const api = readApiSurface();
    const accounts = readServerFile('routes/api/accounts.js');
    const externalApi = readServerFile('routes/api/externalApi.js');
    const imapIdle = readServerFile('routes/api/imapIdle.js');
    const sync = readServerFile('routes/sync.js');
    const tickets = readTicketsSurface();

    assert.match(accounts, /router\.post\('\/accounts', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_ACCOUNT_MANAGE\)/);
    assert.match(accounts, /router\.put\('\/accounts\/:id', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_ACCOUNT_MANAGE\)/);
    assert.match(accounts, /router\.post\('\/accounts\/test', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_ACCOUNT_MANAGE\)/);
    assert.match(accounts, /router\.delete\('\/accounts\/:id', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_ACCOUNT_MANAGE\)/);
    assert.match(externalApi, /router\.post\('\/external-api-keys', authMiddleware, requirePermission\(PERMISSIONS\.EXTERNAL_API_MANAGE\)/);
    assert.match(externalApi, /router\.delete\('\/external-api-keys\/:id', authMiddleware, requirePermission\(PERMISSIONS\.EXTERNAL_API_MANAGE\)/);
    assert.match(externalApi, /router\.delete\('\/external-api-logs', authMiddleware, requirePermission\(PERMISSIONS\.EXTERNAL_API_MANAGE\)/);
    assert.match(imapIdle, /router\.get\('\/imap-idle\/status', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_SYNC_MANAGE\)/);
    assert.match(sync, /router\.post\('\/sync', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_SYNC_MANAGE\)/);
    assert.match(sync, /router\.post\('\/sync\/run', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_SYNC_MANAGE\)/);
    assert.match(sync, /router\.get\('\/sync\/status', authMiddleware, requirePermission\(PERMISSIONS\.MAIL_SYNC_MANAGE\)/);
    assert.match(tickets, /router\.post\('\/categories', authMiddleware, requirePermission\(PERMISSIONS\.TICKET_CATEGORY_MANAGE\)/);

    assert.doesNotMatch(api, /requirePermission\(PERMISSIONS\.SYSTEM_CONFIG\)/);
    assert.doesNotMatch(sync, /requirePermission\(PERMISSIONS\.SYSTEM_CONFIG\)/);
    assert.doesNotMatch(tickets, /requirePermission\(PERMISSIONS\.SYSTEM_CONFIG\)/);
});

test('email, ticket, and attachment read routes require email:view', () => {
    const emails = readServerFile('routes/api/emails.js');
    const tickets = readTicketsSurface();
    const upload = readServerFile('routes/upload.js');

    for (const route of [
        '/emails',
        '/emails/search',
        '/emails/my-tasks',
        '/emails/my-processed',
        '/emails/:id',
        '/emails/:id/thread',
        '/emails/:id/same-sender',
        '/emails/:id/sender-note',
    ]) {
        const escaped = route.replace(/\//g, '\\/');
        assert.match(emails, new RegExp(`router\\.get\\('${escaped}', authMiddleware, requirePermission\\(PERMISSIONS\\.EMAIL_VIEW\\)`));
    }

    for (const route of ['/tickets', '/emails/:emailId/tickets', '/tickets/:id']) {
        const escaped = route.replace(/\//g, '\\/');
        assert.match(tickets, new RegExp(`router\\.get\\('${escaped}', authMiddleware, requirePermission\\(PERMISSIONS\\.EMAIL_VIEW\\)`));
    }

    assert.match(upload, /router\.post\('\/uploads\/:filename\/access-token', authMiddleware, requirePermission\(PERMISSIONS\.EMAIL_VIEW\)/);
    assert.match(upload, /router\.post\('\/download\/:filename\/access-token', authMiddleware, requirePermission\(PERMISSIONS\.EMAIL_VIEW\)/);
    assert.match(upload, /hasPermission\(req\.user, PERMISSIONS\.EMAIL_VIEW\)/);
    assert.match(upload, /hasPermission\(scopedUser, PERMISSIONS\.EMAIL_VIEW\)/);

    for (const id of [
        'api.get.emails',
        'api.get.emails.search',
        'api.get.emails.my-tasks',
        'api.get.emails.my-processed',
        'api.get.emails.by-id',
        'api.get.emails.by-id.thread',
        'api.get.emails.by-id.same-sender',
        'api.get.emails.by-id.sender-note',
        'api.post.emails.by-id.inline-image-token',
        'tickets.get.tickets',
        'tickets.get.tickets.by-id',
        'tickets.get.emails.by-emailId.tickets',
        'upload.post.uploads.by-filename.access-token',
        'upload.post.download.by-filename.access-token',
        'upload.get.download.by-filename',
        'upload.get.uploads.mail-inline.by-refId',
        'upload.get.uploads.by-filename',
    ]) {
        assert.equal(getOperationById(id)?.permissionKey, 'email:view', `${id} must declare email:view`);
    }
});

test('analytics history detail requires authenticated analytics:view access', () => {
    const routes = readServerFile('routes/analytics/reports.js');
    assert.ok(routes.includes("router.get('/report/:id', authMiddleware, requirePermission('analytics:view')"));
    assert.equal(getOperationById('analytics.get.report.by-id')?.permissionKey, 'analytics:view');
});

test('personnel directory routes require personnel view permission', () => {
    const users = readServerFile('routes/users.js');
    const personnel = readServerFile('routes/api/personnel.js');

    assert.match(users, /router\.get\('\/', requirePermission\('personnel:view'\)/);
    assert.match(users, /router\.get\('\/:id', requirePermission\('personnel:view'\)/);
    assert.match(personnel, /router\.get\('\/agents', authMiddleware, requirePermission\('personnel:view'\)/);
    assert.match(personnel, /router\.get\('\/handlers', authMiddleware, requirePermission\('personnel:view'\)/);
});
