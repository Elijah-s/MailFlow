const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');

const models = require('../models');
const { JWT_SECRET } = require('../middleware/auth');
const autoReplyV3Routes = require('../routes/autoReplyV3');
const approvalService = require('../services/autoReplyV3/approvalService');
const publishWorkflow = require('../services/autoReplyV3/publishWorkflow');

function stubMethod(object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    return () => {
        object[key] = original;
    };
}

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

function findRoute(method, path) {
    const layer = autoReplyV3Routes.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack.at(-1).handle;
}

function routeMiddlewareNames(method, path) {
    const layer = autoReplyV3Routes.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack.map(item => item.handle.name);
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function viewOnlyReq(query = {}) {
    return { query, params: {}, user: { role: 'agent', department: 'agent' } };
}

function publishReq(query = {}) {
    return { query, params: {}, user: { role: 'superadmin' } };
}

async function callHandler(method, path, req) {
    const handler = findRoute(method, path);
    const res = createResponse();
    await handler(req, res, error => { throw error; });
    return res;
}

function signTestToken(userId = 9001) {
    return jwt.sign({ userId, username: 'route-test' }, JWT_SECRET, { expiresIn: '1h' });
}

async function callMountedRoute(method, path, { body, user } = {}) {
    const app = express();
    app.use(express.json());
    app.use(autoReplyV3Routes);
    const server = await new Promise(resolve => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const url = `http://127.0.0.1:${server.address().port}${path}`;
    try {
        const response = await fetch(url, {
            method: method.toUpperCase(),
            headers: {
                Authorization: `Bearer ${signTestToken(user?.id || 9001)}`,
                'Content-Type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const payload = await response.json();
        return { statusCode: response.status, body: payload };
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

const approvalTaskFixture = {
    id: 7,
    taskType: 'reply_draft',
    status: 'pending',
    priority: 10,
    decisionPayload: {
        classification: {
            scenario: 'refund_request',
            riskLevel: 'high',
            categorySuggestion: 'account_refund',
            handlingStatusSuggestion: 'open',
        },
        reasonCodes: ['classifier_not_configured'],
    },
    ruleVersionId: 11,
    templateVersionId: 12,
    knowledgeVersionId: 13,
    metadata: {
        reasonCodes: ['high_risk_requires_review'],
        lastError: 'raw smtp error',
    },
    draftReply: {
        id: 22,
        subject: 'Re: refund',
        body: 'body',
        zhReview: 'AutoReply v3 审查\n内部参考资料：\n请先联系支持组确认。',
        aiResponseRaw: '{"raw":true}',
        providerId: 'provider-1',
        model: 'gpt-test',
        knowledgeVersion: 'kv-1',
        error: 'raw draft error',
        metadata: {
            private: true,
            internalReference: '请先联系支持组确认。',
            requiresEditBeforeSend: true,
            knowledgeRefs: [{ id: 13, title: '退款运营资料' }],
        },
    },
    email: {
        id: 1,
        subject: 'Refund',
        from: 'user@example.com',
        fromName: 'User',
        preview: 'refund preview',
        MailAccount: {
            id: 2,
            email: 'support@example.com',
            imapHost: 'imap.example.com',
            smtpHost: 'smtp.example.com',
            username: 'support@example.com',
            password: 'decrypted-secret',
            externalCode: 'ACCOUNT_A',
        },
    },
    account: {
        id: 2,
        email: 'support@example.com',
        imapHost: 'imap.example.com',
        smtpHost: 'smtp.example.com',
        username: 'support@example.com',
        password: 'decrypted-secret',
        externalCode: 'ACCOUNT_A',
    },
};

function operatorRef(kind, id) {
    return Buffer.from(`${kind}:${id}`, 'utf8').toString('base64url');
}

const templateFixture = {
    id: 10,
    key: 'refund_request.initial',
    name: '退款首次回复',
    product: 'ACCOUNT_A',
    scenario: 'refund_request',
    riskLevel: 'medium',
    status: 'published',
    currentVersionId: 20,
    metadata: {
        internal: true,
        categoryNames: ['account_refund'],
        round: 'initial',
        usageNotes: '首次退款且无争议退款记录时使用',
    },
    versions: [{
        id: 20,
        templateId: 10,
        version: 1,
        language: 'en',
        body: 'body',
        status: 'published',
        metadata: { internalVersion: true },
    }],
};

const ruleFixture = {
    id: 30,
    key: 'account.refund.initial.draft',
    name: '退款策略',
    product: 'ACCOUNT_A',
    scenario: 'refund_request',
    riskLevel: 'medium',
    status: 'published',
    currentVersionId: 40,
    metadata: { internal: true },
    versions: [{
        id: 40,
        ruleId: 30,
        version: 1,
        categoryCondition: { names: ['account_refund'] },
        handlingStatusCondition: { values: ['open'] },
        conditions: { scenario: { equals: 'refund_request' } },
        actions: { action: 'draft', templateVersionId: 20 },
        priority: 100,
        status: 'published',
        metadata: { internalVersion: true },
    }],
};

const knowledgeFixture = {
    id: 50,
    version: 'manual-secret',
    product: 'ACCOUNT_A',
    sourceType: 'manual',
    title: '退款处理规则',
    content: 'content',
    contentZh: '中文规则',
    categoryCondition: { names: ['account_refund'] },
    scenario: 'refund_request',
    riskLevel: 'medium',
    status: 'published',
    sourceRefs: [{ id: 'secret' }],
    metadata: { internal: true },
};

const candidateFixture = {
    id: 60,
    sourceType: 'feedback',
    sourceEmailIds: [1, 2],
    candidateType: 'template',
    product: 'ACCOUNT_A',
    categorySuggestion: 'account_refund',
    handlingStatusSuggestion: 'open',
    scenario: 'refund_request',
    riskLevel: 'medium',
    content: 'content',
    contentZh: '中文经验',
    status: 'candidate',
    publishedRef: { id: 'secret' },
    metadata: { internal: true },
};

const runFixture = {
    id: 99,
    emailId: 1,
    accountId: 2,
    status: 'error',
    decision: 'manual_required',
    riskLevel: 'high',
    confidence: 0.4,
    generatedSubject: null,
    generatedBody: null,
    riskReasons: ['classifier_not_configured'],
    knowledgeRefs: [{ id: 'secret' }],
    evidence: [{ quote: 'raw' }],
    verificationResult: { raw: true },
    error: 'raw provider error',
    metadata: {
        autoReplyVersion: 'v3',
        reasonCodes: ['high_risk_requires_review'],
    },
    email: { id: 1, subject: 'Refund' },
};

const feedbackFixture = {
    id: 77,
    emailId: 1,
    draftReplyId: 22,
    runId: 99,
    actorId: 5,
    feedbackType: 'edited_approved',
    originalBody: 'raw original reply',
    finalBody: 'raw final reply',
    editSummary: 'raw edit summary',
    templateVersionId: 12,
    ruleVersionId: 11,
    knowledgeVersionId: 13,
    metadata: {
        reasonCodes: ['high_risk_requires_review'],
        internal: true,
    },
    createdAt: '2026-06-04T00:00:00.000Z',
    updatedAt: '2026-06-04T00:00:00.000Z',
};

test('AutoReply v3 approval task route supports active status set for recoverable errors', async () => {
    let capturedWhere = null;
    const restore = [
        stubMethod(models.AutoReplyApprovalTask, 'findAll', async options => {
            capturedWhere = options.where;
            return [];
        }),
    ];

    try {
        const handler = findRoute('get', '/auto-reply/v3/approval-tasks');
        const res = createResponse();
        await handler(
            { query: { statuses: 'pending,sending,error', limit: '100' } },
            res,
            error => {
                throw error;
            },
        );

        assert.equal(res.statusCode, 200);
        assert.deepEqual(capturedWhere.status[Op.in], ['pending', 'sending', 'error']);
        assert.deepEqual(res.body.items, []);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 view-only approval task route redacts technical fields', async () => {
    const task = {
        id: 7,
        taskType: 'reply_draft',
        status: 'pending',
        priority: 10,
        decisionPayload: {
            classification: {
                scenario: 'refund_request',
                riskLevel: 'high',
                categorySuggestion: 'account_refund',
                handlingStatusSuggestion: 'open',
                providerId: 'provider-1',
                model: 'gpt-test',
                evidence: [{ quote: 'refund' }],
                usage: { totalTokens: 12 },
                raw: { any: true },
            },
            reasonCodes: ['classifier_not_configured'],
        },
        ruleVersionId: 11,
        templateVersionId: 12,
        knowledgeVersionId: 13,
        metadata: {
            reasonCodes: ['high_risk_requires_review'],
            lastError: 'raw smtp error',
        },
        draftReply: {
            id: 22,
            subject: 'Re: refund',
            body: 'body',
            zhReview: 'AutoReply v3 审查\n内部参考资料：\n请先联系支持组确认。',
            aiResponseRaw: '{"raw":true}',
            providerId: 'provider-1',
            model: 'gpt-test',
            knowledgeVersion: 'kv-1',
            error: 'raw draft error',
            metadata: {
                private: true,
                internalReference: '请先联系支持组确认。',
                requiresEditBeforeSend: true,
                knowledgeRefs: [{ id: 13, title: '退款运营资料' }],
            },
        },
        email: { id: 1, subject: 'Refund' },
        account: { id: 2, email: 'support@example.com' },
    };
    const restore = [
        stubMethod(models.AutoReplyApprovalTask, 'findAll', async () => [task]),
    ];

    try {
        const handler = findRoute('get', '/auto-reply/v3/approval-tasks');
        const res = createResponse();
        await handler({ query: {}, user: { role: 'agent', department: 'agent' } }, res, error => { throw error; });

        const item = res.body.items[0];
        assert.equal(res.statusCode, 200);
        assert.equal(hasOwn(item, 'decisionPayload'), false);
        assert.equal(hasOwn(item, 'ruleVersionId'), false);
        assert.equal(hasOwn(item, 'templateVersionId'), false);
        assert.equal(hasOwn(item, 'knowledgeVersionId'), false);
        assert.equal(hasOwn(item, 'metadata'), false);
        assert.equal(hasOwn(item.draftReply, 'error'), false);
        assert.equal(hasOwn(item.draftReply, 'metadata'), false);
        assert.equal(hasOwn(item.draftReply, 'zhReview'), false);
        assert.equal(hasOwn(item.draftReply, 'aiResponseRaw'), false);
        assert.equal(hasOwn(item.draftReply, 'providerId'), false);
        assert.equal(hasOwn(item.draftReply, 'model'), false);
        assert.equal(hasOwn(item.draftReply, 'knowledgeVersion'), false);
        assert.match(item.draftReply.reviewReference, /该回复命中已发布业务资料/);
        assert.doesNotMatch(item.draftReply.reviewReference, /退款运营资料|请先联系支持组确认/);
        assert.equal(hasOwn(item.email, 'MailAccount'), false);
        assert.equal(item.account.email, 'support@example.com');
        assert.equal(hasOwn(item.account, 'password'), false);
        assert.equal(hasOwn(item.account, 'imapHost'), false);
        assert.equal(hasOwn(item.account, 'smtpHost'), false);
        assert.equal(item.classification.scenario, 'refund_request');
        assert.equal(hasOwn(item.classification, 'providerId'), false);
        assert.equal(hasOwn(item.classification, 'model'), false);
        assert.equal(hasOwn(item.classification, 'evidence'), false);
        assert.equal(hasOwn(item.classification, 'usage'), false);
        assert.equal(hasOwn(item.classification, 'raw'), false);
        assert.deepEqual(item.reasonLabels, ['高风险内容，需要人工确认', 'AI 分类服务未配置，需要人工处理']);
        assert.equal(item.hasLastError, true);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 approval task list stays redacted for publish-capable users', async () => {
    const restore = [
        stubMethod(models.AutoReplyApprovalTask, 'findAll', async () => [approvalTaskFixture]),
    ];

    try {
        const res = await callHandler('get', '/auto-reply/v3/approval-tasks', publishReq());
        const item = res.body.items[0];
        assert.equal(res.statusCode, 200);
        assert.equal(hasOwn(item, 'decisionPayload'), false);
        assert.equal(hasOwn(item, 'ruleVersionId'), false);
        assert.equal(hasOwn(item, 'templateVersionId'), false);
        assert.equal(hasOwn(item, 'knowledgeVersionId'), false);
        assert.equal(hasOwn(item, 'metadata'), false);
        assert.equal(hasOwn(item.draftReply, 'error'), false);
        assert.equal(hasOwn(item.account, 'password'), false);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 publish-capable template route keeps technical fields', async () => {
    const template = {
        id: 10,
        key: 'refund_request.initial',
        name: '退款首次回复',
        product: 'ACCOUNT_A',
        scenario: 'refund_request',
        riskLevel: 'medium',
        status: 'published',
        currentVersionId: 20,
        metadata: { internal: true },
        versions: [{
            id: 20,
            templateId: 10,
            version: 1,
            language: 'en',
            body: 'body',
            status: 'published',
            metadata: { internalVersion: true },
        }],
    };
    const restore = [
        stubMethod(models.ReplyTemplate, 'findAll', async () => [template]),
    ];

    try {
        const handler = findRoute('get', '/auto-reply/v3/templates');
        const res = createResponse();
        await handler({ query: {}, user: { role: 'superadmin' } }, res, error => { throw error; });

        const item = res.body.items[0];
        assert.equal(res.statusCode, 200);
        assert.equal(item.key, 'refund_request.initial');
        assert.equal(item.currentVersionId, 20);
        assert.equal(item.currentVersion.id, 20);
        assert.equal(item.currentVersion.metadata.internalVersion, true);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 view-only template and run routes redact technical fields', async () => {
    const template = {
        id: 10,
        key: 'refund_request.initial',
        name: '退款首次回复',
        product: 'ACCOUNT_A',
        scenario: 'refund_request',
        riskLevel: 'medium',
        status: 'published',
        currentVersionId: 20,
        metadata: {
            internal: true,
            categoryNames: ['account_refund'],
            round: 'initial',
            usageNotes: '首次退款且无争议退款记录时使用',
        },
        versions: [{
            id: 20,
            templateId: 10,
            version: 1,
            language: 'en',
            body: 'body',
            status: 'published',
            metadata: { internalVersion: true },
        }],
    };
    const run = {
        id: 99,
        emailId: 1,
        accountId: 2,
        status: 'error',
        decision: 'manual_required',
        riskLevel: 'high',
        confidence: 0.4,
        generatedSubject: null,
        generatedBody: null,
        riskReasons: ['classifier_not_configured'],
        knowledgeRefs: [{ id: 'secret' }],
        evidence: [{ quote: 'raw' }],
        verificationResult: { raw: true },
        zhReview: 'AutoReply v3 审查\n内部参考资料：\n请发到内部处理渠道确认。',
        error: 'raw provider error',
        metadata: {
            autoReplyVersion: 'v3',
            reasonCodes: ['high_risk_requires_review'],
        },
        email: { id: 1, subject: 'Refund' },
    };
    const restore = [
        stubMethod(models.ReplyTemplate, 'findAll', async () => [template]),
        stubMethod(models.AutoReplyRun, 'findAll', async () => [run]),
    ];

    try {
        const req = { query: {}, user: { role: 'agent', department: 'agent' } };
        const templatesHandler = findRoute('get', '/auto-reply/v3/templates');
        const templatesRes = createResponse();
        await templatesHandler(req, templatesRes, error => { throw error; });
        const templateItem = templatesRes.body.items[0];
        assert.equal(hasOwn(templateItem, 'key'), false);
        assert.equal(hasOwn(templateItem, 'currentVersionId'), false);
        assert.equal(hasOwn(templateItem, 'metadata'), false);
        assert.deepEqual(templateItem.operatorSummary.categoryNames, ['account_refund']);
        assert.equal(templateItem.operatorSummary.round, 'initial');
        assert.equal(templateItem.operatorSummary.usageNotes, '首次退款且无争议退款记录时使用');
        assert.equal(hasOwn(templateItem.currentVersion, 'id'), false);
        assert.equal(hasOwn(templateItem.currentVersion, 'templateId'), false);
        assert.equal(hasOwn(templateItem.currentVersion, 'metadata'), false);

        const runsHandler = findRoute('get', '/auto-reply/v3/runs');
        const runsRes = createResponse();
        await runsHandler(req, runsRes, error => { throw error; });
        const runItem = runsRes.body.items[0];
        assert.equal(hasOwn(runItem, 'riskReasons'), false);
        assert.equal(hasOwn(runItem, 'knowledgeRefs'), false);
        assert.equal(hasOwn(runItem, 'evidence'), false);
        assert.equal(hasOwn(runItem, 'verificationResult'), false);
        assert.equal(hasOwn(runItem, 'zhReview'), false);
        assert.equal(hasOwn(runItem, 'error'), false);
        assert.equal(hasOwn(runItem, 'metadata'), false);
        assert.equal(runItem.hasError, true);
        assert.deepEqual(runItem.reasonLabels, ['AI 分类服务未配置，需要人工处理', '高风险内容，需要人工确认']);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 view-only status route redacts technical runtime fields', async () => {
    const restore = [
        stubMethod(models.AutoReplyApprovalTask, 'count', async () => 1),
        stubMethod(models.DraftReply, 'count', async () => 2),
        stubMethod(models.AutoReplyKnowledgeCandidate, 'count', async () => 3),
        stubMethod(models.ReplyTemplate, 'count', async () => 4),
        stubMethod(models.AutomationRule, 'count', async () => 5),
        stubMethod(models.AutoReplyKnowledgeVersion, 'count', async () => 6),
        stubMethod(models.AutoReplyKnowledgeVersion, 'findOne', async () => ({ version: 'v3-secret' })),
        stubMethod(models.AutoReplyRun, 'findAll', async () => [{
            decision: 'error',
            metadata: { autoReplyVersion: 'v3' },
        }]),
    ];

    try {
        const handler = findRoute('get', '/auto-reply/v3/status');
        const res = createResponse();
        await handler({ query: {}, user: { role: 'agent', department: 'agent' } }, res, error => { throw error; });

        assert.equal(res.statusCode, 200);
        assert.equal(hasOwn(res.body, 'enabled'), false);
        assert.equal(hasOwn(res.body, 'draftOnly'), false);
        assert.equal(hasOwn(res.body, 'killSwitch'), false);
        assert.equal(hasOwn(res.body, 'legacy'), false);
        assert.equal(hasOwn(res.body, 'currentKnowledgeVersion'), false);
        assert.equal(hasOwn(res.body, 'latestKnowledgeVersion'), false);
        assert.equal(res.body.status, 'disabled');
        assert.equal(res.body.metrics.pendingApprovals, 1);
        assert.equal(res.body.permissions.canPublish, false);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 approval detail route stays redacted for publish users too', async () => {
    const restore = [
        stubMethod(models.AutoReplyApprovalTask, 'findByPk', async () => approvalTaskFixture),
    ];

    try {
        const handler = findRoute('get', '/auto-reply/v3/approval-tasks/:id');
        const viewRes = createResponse();
        await handler({ ...viewOnlyReq(), params: { id: '7' } }, viewRes, error => { throw error; });
        assert.equal(hasOwn(viewRes.body.task, 'decisionPayload'), false);
        assert.equal(hasOwn(viewRes.body.task, 'templateVersionId'), false);
        assert.equal(hasOwn(viewRes.body.task, 'metadata'), false);
        assert.equal(hasOwn(viewRes.body.task.email, 'MailAccount'), false);
        assert.equal(hasOwn(viewRes.body.task.account, 'password'), false);
        assert.equal(hasOwn(viewRes.body.task.draftReply, 'error'), false);
        assert.equal(hasOwn(viewRes.body.task.draftReply, 'zhReview'), false);
        assert.equal(hasOwn(viewRes.body.task.classification, 'providerId'), false);
        assert.equal(viewRes.body.task.hasLastError, true);

        const publishRes = createResponse();
        await handler({ ...publishReq(), params: { id: '7' } }, publishRes, error => { throw error; });
        assert.equal(hasOwn(publishRes.body.task, 'decisionPayload'), false);
        assert.equal(hasOwn(publishRes.body.task, 'metadata'), false);
        assert.equal(hasOwn(publishRes.body.task.account, 'password'), false);
        assert.equal(hasOwn(publishRes.body.task.email, 'MailAccount'), false);
        assert.equal(hasOwn(publishRes.body.task.draftReply, 'zhReview'), false);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 approval action responses redact task payload for non-technical reviewers', async () => {
    const restore = [
        stubMethod(approvalService, 'approveTask', async () => ({
            success: true,
            task: approvalTaskFixture,
        })),
        stubMethod(approvalService, 'rejectTask', async () => ({
            success: true,
            task: approvalTaskFixture,
        })),
    ];

    try {
        const approveRes = await callHandler('post', '/auto-reply/v3/approval-tasks/:id/approve', {
            params: { id: '7' },
            user: { id: 5, role: 'agent', department: 'support' },
        });
        assert.equal(hasOwn(approveRes.body, 'sentEmail'), false);
        assert.equal(hasOwn(approveRes.body.task, 'decisionPayload'), false);
        assert.equal(hasOwn(approveRes.body.task.account, 'password'), false);
        assert.equal(hasOwn(approveRes.body.task.email, 'MailAccount'), false);
        assert.equal(hasOwn(approveRes.body.task.draftReply, 'zhReview'), false);
        assert.match(approveRes.body.task.draftReply.reviewReference, /该回复命中已发布业务资料/);

        const rejectRes = await callHandler('post', '/auto-reply/v3/approval-tasks/:id/reject', {
            params: { id: '7' },
            body: {},
            user: { id: 5, role: 'agent', department: 'support' },
        });
        assert.equal(hasOwn(rejectRes.body, 'sentEmail'), false);
        assert.equal(hasOwn(rejectRes.body.task, 'decisionPayload'), false);
        assert.equal(hasOwn(rejectRes.body.task.account, 'password'), false);
        assert.equal(hasOwn(rejectRes.body.task.classification, 'providerId'), false);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 rules route redacts for view-only and keeps technical fields for publish users', async () => {
    const restore = [
        stubMethod(models.AutomationRule, 'findAll', async () => [ruleFixture]),
    ];

    try {
        const viewRes = await callHandler('get', '/auto-reply/v3/rules', viewOnlyReq());
        const viewItem = viewRes.body.items[0];
        assert.equal(hasOwn(viewItem, 'key'), false);
        assert.equal(hasOwn(viewItem, 'currentVersionId'), false);
        assert.equal(hasOwn(viewItem, 'metadata'), false);
        assert.equal(hasOwn(viewItem.currentVersion, 'id'), false);
        assert.equal(hasOwn(viewItem.currentVersion, 'ruleId'), false);
        assert.equal(hasOwn(viewItem.currentVersion, 'categoryCondition'), false);
        assert.equal(hasOwn(viewItem.currentVersion, 'handlingStatusCondition'), false);
        assert.equal(hasOwn(viewItem.currentVersion, 'conditions'), false);
        assert.equal(hasOwn(viewItem.currentVersion, 'actions'), false);
        assert.equal(hasOwn(viewItem.currentVersion, 'metadata'), false);

        const publishRes = await callHandler('get', '/auto-reply/v3/rules', publishReq());
        const publishItem = publishRes.body.items[0];
        assert.equal(publishItem.key, 'account.refund.initial.draft');
        assert.equal(publishItem.currentVersionId, 40);
        assert.equal(publishItem.currentVersion.id, 40);
        assert.deepEqual(publishItem.currentVersion.categoryCondition, { names: ['account_refund'] });
        assert.deepEqual(publishItem.currentVersion.handlingStatusCondition, { values: ['open'] });
        assert.equal(publishItem.currentVersion.actions.templateVersionId, 20);
        assert.equal(publishItem.currentVersion.metadata.internalVersion, true);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 knowledge route redacts for view-only and keeps technical fields for publish users', async () => {
    const restore = [
        stubMethod(models.AutoReplyKnowledgeVersion, 'findAll', async () => [knowledgeFixture]),
    ];

    try {
        const viewRes = await callHandler('get', '/auto-reply/v3/knowledge-versions', viewOnlyReq());
        const viewItem = viewRes.body.items[0];
        assert.equal(hasOwn(viewItem, 'version'), false);
        assert.equal(hasOwn(viewItem, 'sourceType'), false);
        assert.equal(hasOwn(viewItem, 'sourceRefs'), false);
        assert.equal(hasOwn(viewItem, 'metadata'), false);
        assert.equal(viewItem.title, '退款处理规则');

        const publishRes = await callHandler('get', '/auto-reply/v3/knowledge-versions', publishReq());
        const publishItem = publishRes.body.items[0];
        assert.equal(publishItem.version, 'manual-secret');
        assert.equal(publishItem.sourceType, 'manual');
        assert.equal(publishItem.sourceRefs[0].id, 'secret');
        assert.equal(publishItem.metadata.internal, true);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 knowledge creation persists business effective window', async () => {
    let capturedValues = null;
    const restore = [
        stubMethod(models.AutoReplyKnowledgeVersion, 'create', async values => {
            capturedValues = values;
            return { id: 88, ...values };
        }),
    ];

    try {
        const handler = findRoute('post', '/auto-reply/v3/knowledge-versions');
        const res = createResponse();
        await handler({
            body: {
                title: '退款规则',
                content: '客服处理要求',
                effectiveFrom: '2026-06-04T01:00',
                expiresAt: '2026-07-04T01:00',
            },
            user: { role: 'admin' },
        }, res, error => { throw error; });

        assert.equal(res.statusCode, 201);
        assert.equal(capturedValues.effectiveFrom, '2026-06-04T01:00');
        assert.equal(capturedValues.expiresAt, '2026-07-04T01:00');
        assert.equal(res.body.version.effectiveFrom, '2026-06-04T01:00');
        assert.equal(res.body.version.expiresAt, '2026-07-04T01:00');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator submission rejects empty business content', async () => {
    const restore = [
        stubMethod(models.MailAccount, 'findAll', async () => [{ externalCode: 'ACCOUNT_A' }]),
    ];

    try {
        const res = await callHandler('post', '/auto-reply/v3/operator/submissions', {
            body: { content: '   ' },
            user: { id: 5, role: 'admin' },
        });

        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, '请粘贴需要更新的资料内容');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator submission stores refund text as high-risk draft material', async () => {
    let capturedValues = null;
    const restore = [
        stubMethod(models.MailAccount, 'findAll', async () => [{ externalCode: 'ACCOUNT_C' }]),
        stubMethod(models.AutoReplyKnowledgeVersion, 'create', async values => {
            capturedValues = values;
            return { id: 188, ...values };
        }),
    ];

    try {
        const res = await callHandler('post', '/auto-reply/v3/operator/submissions', {
            body: {
                title: '退款处理更新',
                product: 'ACCOUNT_C',
                content: '用户申请退款时，需要先查询争议退款记录；没有争议记录则婉拒退款。',
                sourceNote: '运营群 6.5 更新',
            },
            user: { id: 5, role: 'admin' },
        });

        assert.equal(res.statusCode, 201);
        assert.equal(capturedValues.status, 'draft');
        assert.equal(capturedValues.product, 'ACCOUNT_C');
        assert.equal(capturedValues.sourceType, 'operator_submission');
        assert.equal(capturedValues.scenario, 'refund_request');
        assert.equal(capturedValues.riskLevel, 'high');
        assert.deepEqual(capturedValues.categoryCondition, { names: ['account_refund'] });
        assert.equal(capturedValues.metadata.operatorSubmitted, true);
        assert.equal(capturedValues.metadata.originalContent, '用户申请退款时，需要先查询争议退款记录；没有争议记录则婉拒退款。');
        assert.equal(res.body.material.ref, operatorRef('knowledge', 188));
        assert.equal(res.body.material.statusLabel, '草稿待确认');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator submission preserves specific refund scenarios before generic refund', async () => {
    const captured = [];
    const cases = [
        ['误操作购买年订阅，要求降级为月订阅并退还差价。', 'downgrade_refund'],
        ['用户对生成效果不满意，要求退款。', 'effect_unsatisfied_refund'],
        ['用户因为技术问题退款，上传失败导致无法使用。', 'technical_refund'],
        ['争议退款被驳回后用户再次申请退款。', 'dispute_rejected_refund'],
        ['用户申请取消续订并退款。', 'billing_cancel_refund'],
    ];
    const restore = [
        stubMethod(models.MailAccount, 'findAll', async () => [{ externalCode: 'ACCOUNT_A' }]),
        stubMethod(models.AutoReplyKnowledgeVersion, 'create', async values => {
            captured.push(values);
            return { id: 300 + captured.length, ...values };
        }),
    ];

    try {
        for (const [content] of cases) {
            const res = await callHandler('post', '/auto-reply/v3/operator/submissions', {
                body: { product: 'ACCOUNT_A', content },
                user: { id: 5, role: 'admin' },
            });
            assert.equal(res.statusCode, 201);
        }

        assert.deepEqual(captured.map(item => item.scenario), cases.map(([, scenario]) => scenario));
        assert.ok(captured.every(item => item.riskLevel === 'high'));
        assert.ok(captured.every(item => item.categoryCondition.names.includes('account_refund')));
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator submission requires business line', async () => {
    const restore = [
        stubMethod(models.MailAccount, 'findAll', async () => [{ externalCode: 'ACCOUNT_A' }]),
    ];

    try {
        const res = await callHandler('post', '/auto-reply/v3/operator/submissions', {
            body: {
                title: '额度说明',
                content: '额度扣减规则更新。',
            },
            user: { id: 5, role: 'admin' },
        });

        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, '请选择这条资料适用的业务线');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator submission rejects unknown business lines', async () => {
    const restore = [
        stubMethod(models.MailAccount, 'findAll', async () => [{ externalCode: 'ACCOUNT_A' }]),
    ];

    try {
        const res = await callHandler('post', '/auto-reply/v3/operator/submissions', {
            body: {
                product: 'ACCOUNT_C',
                content: '退款规则更新。',
            },
            user: { id: 5, role: 'admin' },
        });

        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, '所选业务线不存在，请从当前邮箱业务线列表中重新选择');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator materials show current published version and pending draft separately', async () => {
    const restore = [
        stubMethod(models.EmailCategory, 'findAll', async () => []),
        stubMethod(models.ReplyTemplate, 'findAll', async () => [{
            id: 10,
            name: '额度回复',
            product: 'ACCOUNT_A',
            status: 'published',
            currentVersionId: 20,
            versions: [
                { id: 20, version: 1, bodyZh: '已发布额度回复', status: 'published', updatedAt: '2026-06-01T00:00:00.000Z' },
                { id: 21, version: 2, bodyZh: '待确认额度回复', status: 'draft', updatedAt: '2026-06-05T00:00:00.000Z' },
            ],
        }]),
        stubMethod(models.AutomationRule, 'findAll', async () => []),
        stubMethod(models.AutoReplyKnowledgeVersion, 'findAll', async () => []),
    ];

    try {
        const res = await callHandler('get', '/auto-reply/v3/operator/materials', {
            query: {},
            user: { id: 5, role: 'agent', department: 'support' },
        });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.items.length, 2);
        assert.deepEqual(res.body.items.map(item => item.status).sort(), ['draft', 'published']);
        assert.ok(res.body.items.find(item => item.status === 'published').bodyDetail.includes('已发布额度回复'));
        assert.ok(res.body.items.find(item => item.status === 'draft').bodyDetail.includes('待确认额度回复'));
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator publish route requires explicit behavior-change acknowledgement middleware', () => {
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/operator/materials/:ref/publish').includes('requirePublishAcknowledgement'));
});

test('AutoReply v3 technical mutation routes are superadmin-only and publish requires acknowledgement middleware', () => {
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/templates').includes('requireSuperAdmin'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/rules').includes('requireSuperAdmin'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/knowledge-versions').includes('requireSuperAdmin'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/template-versions/:id/publish').includes('requireSuperAdmin'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/template-versions/:id/publish').includes('requirePublishAcknowledgement'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/rule-versions/:id/publish').includes('requireSuperAdmin'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/rule-versions/:id/publish').includes('requirePublishAcknowledgement'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/knowledge-versions/:id/publish').includes('requireSuperAdmin'));
    assert.ok(routeMiddlewareNames('post', '/auto-reply/v3/knowledge-versions/:id/publish').includes('requirePublishAcknowledgement'));
});

test('AutoReply v3 mounted route denies support users on technical mutation API', async () => {
    const restore = [
        stubMethod(models.User, 'findByPk', async () => ({
            id: 9001,
            username: 'support-user',
            displayName: 'Support User',
            role: 'admin',
            department: 'support',
            employeeId: null,
        })),
    ];

    try {
        const res = await callMountedRoute('post', '/auto-reply/v3/templates', {
            body: { key: 'debug.template', name: 'Debug template', body: 'body' },
        });
        assert.equal(res.statusCode, 403);
        assert.equal(res.body.error, '需要超级管理员权限');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 mounted operator material routes deny users without publish permission', async () => {
    const restore = [
        stubMethod(models.User, 'findByPk', async () => ({
            id: 9004,
            username: 'frontline-agent',
            displayName: 'Frontline Agent',
            role: 'agent',
            department: 'agent',
            employeeId: null,
        })),
    ];

    try {
        const approveRes = await callMountedRoute('post', `/auto-reply/v3/operator/materials/${operatorRef('knowledge', 188)}/approve`, {
            body: {},
            user: { id: 9004 },
        });
        assert.equal(approveRes.statusCode, 403);
        assert.equal(approveRes.body.error, '权限不足');

        const publishRes = await callMountedRoute('post', `/auto-reply/v3/operator/materials/${operatorRef('knowledge', 188)}/publish`, {
            body: { acknowledgedBehaviorChange: true },
            user: { id: 9004 },
        });
        assert.equal(publishRes.statusCode, 403);
        assert.equal(publishRes.body.error, '权限不足');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 mounted operator publish route enforces acknowledgement before handler', async () => {
    const restore = [
        stubMethod(models.User, 'findByPk', async () => ({
            id: 9002,
            username: 'superadmin',
            displayName: 'Super Admin',
            role: 'superadmin',
            department: null,
            employeeId: null,
        })),
    ];

    try {
        const res = await callMountedRoute('post', `/auto-reply/v3/operator/materials/${operatorRef('knowledge', 188)}/publish`, {
            body: {},
            user: { id: 9002 },
        });
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 'PUBLISH_ACK_REQUIRED');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 mounted technical publish route enforces acknowledgement before handler', async () => {
    const restore = [
        stubMethod(models.User, 'findByPk', async () => ({
            id: 9003,
            username: 'superadmin',
            displayName: 'Super Admin',
            role: 'superadmin',
            department: null,
            employeeId: null,
        })),
    ];

    try {
        const res = await callMountedRoute('post', '/auto-reply/v3/knowledge-versions/188/publish', {
            body: {},
            user: { id: 9003 },
        });
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 'PUBLISH_ACK_REQUIRED');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 operator approval uses opaque material reference instead of frontend type fields', async () => {
    const version = { id: 188, status: 'draft' };
    let approvedVersion = null;
    const restore = [
        stubMethod(models.AutoReplyKnowledgeVersion, 'findByPk', async id => {
            assert.equal(id, 188);
            return version;
        }),
        stubMethod(publishWorkflow, 'approveVersion', async (record, options) => {
            approvedVersion = { record, options };
            return { ...record, status: 'approved' };
        }),
    ];

    try {
        const res = await callHandler('post', '/auto-reply/v3/operator/materials/:ref/approve', {
            params: { ref: operatorRef('knowledge', 188) },
            body: {},
            user: { id: 5, role: 'superadmin' },
        });

        assert.equal(res.statusCode, 200);
        assert.equal(approvedVersion.record, version);
        assert.equal(approvedVersion.options.actorId, 5);
        assert.equal(res.body.version.status, 'approved');
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 candidates route redacts for view-only and keeps technical fields for publish users', async () => {
    const restore = [
        stubMethod(models.AutoReplyKnowledgeCandidate, 'findAll', async () => [candidateFixture]),
    ];

    try {
        const viewRes = await callHandler('get', '/auto-reply/v3/candidates', viewOnlyReq());
        const viewItem = viewRes.body.items[0];
        assert.equal(hasOwn(viewItem, 'sourceType'), false);
        assert.equal(hasOwn(viewItem, 'sourceEmailIds'), false);
        assert.equal(hasOwn(viewItem, 'publishedRef'), false);
        assert.equal(hasOwn(viewItem, 'metadata'), false);
        assert.equal(viewItem.hasSourceEmails, true);

        const publishRes = await callHandler('get', '/auto-reply/v3/candidates', publishReq());
        const publishItem = publishRes.body.items[0];
        assert.equal(publishItem.sourceType, 'feedback');
        assert.deepEqual(publishItem.sourceEmailIds, [1, 2]);
        assert.equal(publishItem.publishedRef.id, 'secret');
        assert.equal(publishItem.metadata.internal, true);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 runs route stays redacted for publish users', async () => {
    const restore = [
        stubMethod(models.AutoReplyRun, 'findAll', async () => [runFixture]),
    ];

    try {
        const publishRes = await callHandler('get', '/auto-reply/v3/runs', publishReq());
        const publishItem = publishRes.body.items[0];
        assert.equal(hasOwn(publishItem, 'riskReasons'), false);
        assert.equal(hasOwn(publishItem, 'knowledgeRefs'), false);
        assert.equal(hasOwn(publishItem, 'evidence'), false);
        assert.equal(hasOwn(publishItem, 'verificationResult'), false);
        assert.equal(hasOwn(publishItem, 'zhReview'), false);
        assert.equal(hasOwn(publishItem, 'error'), false);
        assert.equal(hasOwn(publishItem, 'metadata'), false);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 feedbacks route redacts for view-only and keeps technical fields for publish users', async () => {
    const restore = [
        stubMethod(models.AutoReplyFeedback, 'findAll', async () => [feedbackFixture]),
    ];

    try {
        const viewRes = await callHandler('get', '/auto-reply/v3/feedbacks', viewOnlyReq());
        const viewItem = viewRes.body.items[0];
        assert.equal(hasOwn(viewItem, 'draftReplyId'), false);
        assert.equal(hasOwn(viewItem, 'runId'), false);
        assert.equal(hasOwn(viewItem, 'actorId'), false);
        assert.equal(hasOwn(viewItem, 'originalBody'), false);
        assert.equal(hasOwn(viewItem, 'finalBody'), false);
        assert.equal(hasOwn(viewItem, 'editSummary'), false);
        assert.equal(hasOwn(viewItem, 'templateVersionId'), false);
        assert.equal(hasOwn(viewItem, 'ruleVersionId'), false);
        assert.equal(hasOwn(viewItem, 'knowledgeVersionId'), false);
        assert.equal(hasOwn(viewItem, 'metadata'), false);
        assert.equal(viewItem.hasOriginalBody, true);
        assert.equal(viewItem.hasFinalBody, true);
        assert.equal(viewItem.hasEditSummary, true);
        assert.deepEqual(viewItem.reasonLabels, ['高风险内容，需要人工确认']);

        const publishRes = await callHandler('get', '/auto-reply/v3/feedbacks', publishReq());
        const publishItem = publishRes.body.items[0];
        assert.equal(publishItem.draftReplyId, 22);
        assert.equal(publishItem.runId, 99);
        assert.equal(publishItem.actorId, 5);
        assert.equal(publishItem.originalBody, 'raw original reply');
        assert.equal(publishItem.finalBody, 'raw final reply');
        assert.equal(publishItem.editSummary, 'raw edit summary');
        assert.equal(publishItem.templateVersionId, 12);
        assert.equal(publishItem.ruleVersionId, 11);
        assert.equal(publishItem.knowledgeVersionId, 13);
        assert.equal(publishItem.metadata.internal, true);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});

test('AutoReply v3 publish-capable status route keeps technical runtime fields', async () => {
    const restore = [
        stubMethod(models.AutoReplyApprovalTask, 'count', async () => 1),
        stubMethod(models.DraftReply, 'count', async () => 2),
        stubMethod(models.AutoReplyKnowledgeCandidate, 'count', async () => 3),
        stubMethod(models.ReplyTemplate, 'count', async () => 4),
        stubMethod(models.AutomationRule, 'count', async () => 5),
        stubMethod(models.AutoReplyKnowledgeVersion, 'count', async () => 6),
        stubMethod(models.AutoReplyKnowledgeVersion, 'findOne', async () => ({ version: 'v3-secret' })),
        stubMethod(models.AutoReplyRun, 'findAll', async () => [{
            decision: 'error',
            metadata: { autoReplyVersion: 'v3' },
        }]),
    ];

    try {
        const res = await callHandler('get', '/auto-reply/v3/status', publishReq());
        assert.equal(hasOwn(res.body, 'enabled'), true);
        assert.equal(hasOwn(res.body, 'draftOnly'), true);
        assert.equal(hasOwn(res.body, 'killSwitch'), true);
        assert.equal(hasOwn(res.body, 'legacy'), true);
        assert.equal(res.body.currentKnowledgeVersion, 'v3-secret');
        assert.equal(res.body.latestKnowledgeVersion, 'v3-secret');
        assert.equal(res.body.permissions.canPublish, true);
    } finally {
        restore.reverse().forEach(fn => fn());
    }
});
