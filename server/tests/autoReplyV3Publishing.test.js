const test = require('node:test');
const assert = require('node:assert/strict');

const publishedCatalog = require('../services/autoReplyV3/publishedCatalog');
const publishWorkflow = require('../services/autoReplyV3/publishWorkflow');
const templateRenderer = require('../services/autoReplyV3/templateRenderer');
const orchestrator = require('../services/autoReplyV3/orchestrator');

const enabledConfig = {
    isV3Killed: () => false,
    isV3Enabled: () => true,
    isV3DraftOnly: () => true,
};

function fakeRecord(values) {
    return {
        ...values,
        async update(nextValues) {
            Object.assign(this, nextValues);
            return this;
        },
    };
}

test('v3 catalog loads only published rules and sorts by priority', async () => {
    const result = await publishedCatalog.loadPublishedRuleVersions({
        models: {
            AutomationRule: {},
            AutomationRuleVersion: {
                findAll: async () => [
                    { id: 3, status: 'draft', priority: 1 },
                    { id: 2, status: 'published', priority: 20, rule: { currentVersionId: 2 } },
                    { id: 1, status: 'published', priority: 5, rule: { currentVersionId: 1 } },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.id), [1, 2]);
});

test('v3 catalog loads only current published rule versions', async () => {
    const result = await publishedCatalog.loadPublishedRuleVersions({
        models: {
            AutomationRule: {},
            AutomationRuleVersion: {
                findAll: async () => [
                    { id: 1, status: 'published', priority: 1, rule: { key: 'usage', currentVersionId: 2 } },
                    { id: 2, status: 'published', priority: 1, rule: { key: 'usage', currentVersionId: 2 } },
                    { id: 3, status: 'published', priority: 1, rule: { key: 'other', currentVersionId: 3 } },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.id), [2, 3]);
});

test('v3 catalog keeps parent template key on published template versions', async () => {
    const result = await publishedCatalog.loadPublishedTemplateVersions({
        accountId: 10,
        models: {
            ReplyTemplate: {},
            ReplyTemplateVersion: {
                findAll: async () => [
                    { id: 1, status: 'published', template: { key: 'global.template', accountId: null, currentVersionId: 1 } },
                    { id: 2, status: 'published', template: { key: 'account.template', accountId: 10, currentVersionId: 2 } },
                    { id: 3, status: 'published', template: { key: 'other.template', accountId: 11, currentVersionId: 3 } },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.template.key), ['global.template', 'account.template']);
});

test('v3 catalog loads only current published template versions', async () => {
    const result = await publishedCatalog.loadPublishedTemplateVersions({
        accountId: 10,
        models: {
            ReplyTemplate: {},
            ReplyTemplateVersion: {
                findAll: async () => [
                    { id: 1, status: 'published', template: { key: 'account.template', accountId: 10, currentVersionId: 2 } },
                    { id: 2, status: 'published', template: { key: 'account.template', accountId: 10, currentVersionId: 2 } },
                    { id: 3, status: 'draft', template: { key: 'draft.template', accountId: 10, currentVersionId: 3 } },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.id), [2]);
});

test('v3 catalog filters published knowledge by effective window and scenario', async () => {
    const result = await publishedCatalog.loadPublishedKnowledgeVersions({
        now: new Date('2026-06-03T12:00:00.000Z'),
        product: 'ACCOUNT_A',
        scenario: 'how_to_use',
        category: 'usage_general_help',
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [
                    {
                        id: 1,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'how_to_use',
                        categoryCondition: { names: ['usage_general_help'] },
                        effectiveFrom: '2026-06-03T00:00:00.000Z',
                        expiresAt: '2026-06-04T00:00:00.000Z',
                    },
                    {
                        id: 2,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'how_to_use',
                        effectiveFrom: '2026-06-04T00:00:00.000Z',
                    },
                    {
                        id: 3,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'refund_request',
                    },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.id), [1]);
});

test('v3 catalog does not cross-match product-scoped knowledge when product is unresolved', async () => {
    const result = await publishedCatalog.loadPublishedKnowledgeVersions({
        product: null,
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [
                    { id: 1, status: 'published', product: 'ACCOUNT_A' },
                    { id: 2, status: 'published', product: 'ACCOUNT_C' },
                    { id: 3, status: 'published', product: null },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.id), [3]);
});

test('v3 catalog matches high-risk refund knowledge for medium-risk refund classifications', async () => {
    const result = await publishedCatalog.loadPublishedKnowledgeVersions({
        product: 'ACCOUNT_A',
        scenario: 'refund_request',
        riskLevel: 'medium',
        category: 'account_refund',
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [
                    {
                        id: 4,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'refund_request',
                        riskLevel: 'high',
                        categoryCondition: { names: ['account_refund'] },
                        contentZh: '高风险退款处理资料',
                    },
                    {
                        id: 5,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'how_to_use',
                        riskLevel: 'high',
                        categoryCondition: { names: ['usage_general_help'] },
                        contentZh: '非退款高风险资料',
                    },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.id), [4]);
});

test('v3 catalog matches legacy refund-family knowledge scenarios for refund context', async () => {
    const result = await publishedCatalog.loadPublishedKnowledgeVersions({
        product: 'ACCOUNT_A',
        scenario: 'refund_request',
        riskLevel: 'medium',
        category: 'account_refund',
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [
                    {
                        id: 7,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'billing_refund_cancellation_dispute',
                        riskLevel: 'high',
                        categoryCondition: { names: ['account_refund', 'account_subscription'] },
                        contentZh: 'legacy 退款家族资料',
                    },
                ],
            },
        },
    });

    assert.deepEqual(result.map(item => item.id), [7]);
});

test('v3 catalog keeps high-risk non-refund knowledge gated by risk level', async () => {
    const result = await publishedCatalog.loadPublishedKnowledgeVersions({
        product: 'ACCOUNT_A',
        scenario: 'how_to_use',
        riskLevel: 'low',
        category: 'usage_general_help',
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [
                    {
                        id: 6,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'how_to_use',
                        riskLevel: 'high',
                        categoryCondition: { names: ['usage_general_help'] },
                        contentZh: '非退款高风险资料',
                    },
                ],
            },
        },
    });

    assert.deepEqual(result, []);
});

test('v3 publish workflow approves draft versions only', async () => {
    const version = fakeRecord({ id: 10, status: 'draft' });
    await publishWorkflow.approveVersion(version, {
        actorId: 7,
        now: new Date('2026-06-03T00:00:00.000Z'),
    });

    assert.equal(version.status, 'approved');
    assert.equal(version.approvedBy, 7);

    await assert.rejects(
        () => publishWorkflow.approveVersion(fakeRecord({ id: 11, status: 'published' }), { actorId: 7 }),
        /Only draft versions can be approved/,
    );
});

test('v3 publish workflow publishes approved versions and updates parent currentVersionId', async () => {
    const version = fakeRecord({ id: 20, status: 'approved' });
    const parent = fakeRecord({ id: 3, status: 'draft', currentVersionId: null });

    await publishWorkflow.publishVersion(version, parent, {
        actorId: 8,
        now: new Date('2026-06-03T00:00:00.000Z'),
        transaction: { id: 'tx' },
    });

    assert.equal(version.status, 'published');
    assert.equal(version.publishedBy, 8);
    assert.equal(parent.status, 'published');
    assert.equal(parent.currentVersionId, 20);

    await assert.rejects(
        () => publishWorkflow.publishVersion(fakeRecord({ id: 21, status: 'draft' }), parent, { actorId: 8 }),
        /Only approved versions can be published/,
    );
});

test('v3 publish workflow requires a transaction when updating parent currentVersionId', async () => {
    await assert.rejects(
        () => publishWorkflow.publishVersion(
            fakeRecord({ id: 22, status: 'approved' }),
            fakeRecord({ id: 4, status: 'draft', currentVersionId: null }),
            { actorId: 8 },
        ),
        /transaction is required/,
    );
});

test('v3 publish workflow can open a sequelize transaction when supplied', async () => {
    const calls = [];
    const transaction = { id: 'tx-opened' };
    const sequelize = {
        async transaction(callback) {
            calls.push('transaction');
            return callback(transaction);
        },
    };
    const version = fakeRecord({ id: 23, status: 'approved' });
    const parent = fakeRecord({ id: 5, status: 'draft', currentVersionId: null });

    await publishWorkflow.publishVersion(version, parent, {
        actorId: 8,
        now: new Date('2026-06-03T00:00:00.000Z'),
        sequelize,
    });

    assert.deepEqual(calls, ['transaction']);
    assert.equal(version.status, 'published');
    assert.equal(parent.currentVersionId, 23);
});

test('v3 template renderer replaces declared variables', () => {
    const result = templateRenderer.renderTemplateVersion({
        id: 30,
        language: 'en',
        subject: 'Hello {{ userName }}',
        body: 'Your {{ product }} subscription is active.',
        bodyZh: '{{ product }} 订阅仍可使用。',
        variables: ['userName', 'product'],
        template: { key: 'account_subscription.initial' },
    }, {
        userName: 'Alex',
        product: 'ACCOUNT_A',
    });

    assert.equal(result.subject, 'Hello Alex');
    assert.equal(result.body, 'Your ACCOUNT_A subscription is active.');
    assert.equal(result.bodyZh, 'ACCOUNT_A 订阅仍可使用。');
    assert.equal(result.templateKey, 'account_subscription.initial');
});

test('v3 template renderer fails loudly on missing variables', () => {
    assert.throws(
        () => templateRenderer.renderTemplateVersion({
            id: 31,
            body: 'Hello {{ userName }}',
            variables: ['userName'],
        }, {}),
        /Missing template variables: userName/,
    );
});

test('v3 orchestrator attaches rendered draftSuggestion for generic published template draft', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 2001,
        direction: 'incoming',
        accountId: 1,
        subject: 'How to use ACCOUNT_A?',
        text: 'How do I create a file?',
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'usage_general_help', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'low',
            confidence: 0.9,
        }),
        loadPublishedRuleVersions: async () => [
            {
                id: 40,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'draft', templateVersionId: 50 },
            },
        ],
        loadPublishedTemplateVersions: async () => [
            {
                id: 50,
                status: 'published',
                subject: 'Using {{ product }}',
                body: 'You can start from the Create page in {{ product }}.',
                variables: ['product'],
                template: { key: 'usage_general_help.how_to_use', currentVersionId: 50 },
            },
        ],
        loadPublishedKnowledgeVersions: async () => [],
        buildTemplateVariables: async () => ({ product: 'ACCOUNT_A' }),
    });

    assert.equal(result.phase, 'C');
    assert.equal(result.decision, 'draft');
    assert.equal(result.draftSuggestion.subject, 'Using ACCOUNT_A');
    assert.equal(result.draftSuggestion.body, 'You can start from the Create page in ACCOUNT_A.');
});

test('v3 orchestrator appends matched knowledge to template drafts and requires editing', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 2003,
        direction: 'incoming',
        accountId: 1,
        subject: 'How to use ACCOUNT_A?',
        text: 'How do I create a file?',
        MailAccount: { externalCode: 'ACCOUNT_A' },
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'usage_general_help', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'usage_general_help',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'how_to_use',
            riskLevel: 'low',
            confidence: 0.9,
        }),
        loadPublishedRuleVersions: async () => [
            {
                id: 40,
                status: 'published',
                priority: 1,
                categoryCondition: { names: ['usage_general_help'] },
                actions: { action: 'draft', templateVersionId: 50 },
            },
        ],
        loadPublishedTemplateVersions: async () => [
            {
                id: 50,
                status: 'published',
                subject: 'Using {{ product }}',
                body: 'You can start from the Create page in {{ product }}.',
                variables: ['product'],
                template: { key: 'usage_general_help.how_to_use', currentVersionId: 50 },
            },
        ],
        loadPublishedKnowledgeVersions: async (email, classification) => {
            assert.equal(email.MailAccount.externalCode, 'ACCOUNT_A');
            assert.equal(classification.scenario, 'how_to_use');
            return [{
                id: 89,
                title: '数据恢复补充说明',
                sourceType: 'operator_submission',
                contentZh: '用户需要先进入 Create 页面并选择风格。',
                status: 'published',
            }];
        },
        buildTemplateVariables: async () => ({ product: 'ACCOUNT_A' }),
    });

    assert.equal(result.decision, 'approval_required');
    assert.equal(result.requiresEditBeforeSend, true);
    assert.equal(result.selectedKnowledgeVersionId, 89);
    assert.equal(result.draftSuggestion.body, 'You can start from the Create page in ACCOUNT_A.');
    assert.doesNotMatch(result.draftSuggestion.body, /内部参考/);
    assert.doesNotMatch(result.draftSuggestion.body, /用户需要先进入 Create 页面/);
    assert.match(result.draftSuggestion.internalReference, /用户需要先进入 Create 页面/);
});

test('v3 orchestrator filters default knowledge lookup by MailAccount externalCode', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 2004,
        direction: 'incoming',
        accountId: 1,
        subject: 'Account C quota',
        text: 'How does account quota work?',
        MailAccount: { externalCode: 'ACCOUNT_C' },
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'account_transfer', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'account_transfer',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'billing_account_subscription_transfer',
            riskLevel: 'medium',
            confidence: 0.9,
        }),
        loadPublishedRuleVersions: async () => [],
        loadPublishedTemplateVersions: async () => [],
        models: {
            AutoReplyKnowledgeVersion: {
                findAll: async () => [
                    {
                        id: 90,
                        status: 'published',
                        product: 'ACCOUNT_A',
                        scenario: 'billing_account_subscription_transfer',
                        riskLevel: 'medium',
                        categoryCondition: { names: ['account_transfer'] },
                        contentZh: 'ACCOUNT_A 额度规则',
                    },
                    {
                        id: 91,
                        status: 'published',
                        product: 'ACCOUNT_C',
                        scenario: 'billing_account_subscription_transfer',
                        riskLevel: 'medium',
                        categoryCondition: { names: ['account_transfer'] },
                        contentZh: 'Account C 额度规则',
                    },
                ],
            },
        },
    });

    assert.equal(result.selectedKnowledgeVersionId, 91);
    assert.match(result.draftSuggestion.internalReference, /Account C 额度规则/);
    assert.doesNotMatch(result.draftSuggestion.internalReference, /ACCOUNT_A 额度规则/);
    assert.doesNotMatch(result.draftSuggestion.body, /Account C 额度规则/);
    assert.doesNotMatch(result.draftSuggestion.body, /ACCOUNT_A 额度规则/);
});

test('v3 orchestrator uses matched published knowledge as edit-required draft reference', async () => {
    const result = await orchestrator.onIncomingEmailSaved({
        id: 2002,
        direction: 'incoming',
        accountId: 1,
        subject: 'Quota question',
        text: 'How does account quota work?',
    }, {
        config: enabledConfig,
        loadCategories: async () => [{ name: 'account_transfer', isActive: true }],
        classifierClient: async () => ({
            categorySuggestion: 'account_transfer',
            handlingStatusSuggestion: 'pending_verification',
            scenario: 'billing_account_subscription_transfer',
            riskLevel: 'medium',
            confidence: 0.88,
        }),
        loadPublishedRuleVersions: async () => [],
        loadPublishedTemplateVersions: async () => [],
        loadPublishedKnowledgeVersions: async () => [{
            id: 88,
            title: '额度说明',
            sourceType: 'operator_submission',
            contentZh: '额度有效期和扣减规则以后台订阅状态为准。',
            status: 'published',
        }],
    });

    assert.equal(result.decision, 'approval_required');
    assert.equal(result.selectedKnowledgeVersionId, 88);
    assert.equal(result.requiresEditBeforeSend, true);
    assert.equal(result.draftSuggestion.knowledgeVersionId, 88);
    assert.match(result.draftSuggestion.body, /人工改写为可直接发送给用户/);
    assert.doesNotMatch(result.draftSuggestion.body, /额度有效期和扣减规则/);
    assert.match(result.draftSuggestion.internalReference, /额度有效期和扣减规则/);
    assert.deepEqual(result.knowledgeRefs, [{ id: 88, title: '额度说明', sourceType: 'operator_submission' }]);
});
