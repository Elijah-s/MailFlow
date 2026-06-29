const test = require('node:test');
const assert = require('node:assert/strict');

const builder = require('../services/autoReplyV3/learningCandidateBuilder');
const workflow = require('../services/autoReplyV3/candidateWorkflow');

function fakeCandidate(values) {
    return {
        ...values,
        async update(nextValues) {
            Object.assign(this, nextValues);
            return this;
        },
    };
}

test('v3 learning builds knowledge candidate with source ids and category suggestions', () => {
    const candidate = builder.buildKnowledgeCandidate({
        sourceEmailIds: [1, 2, 2],
        finalBody: 'Use the Create page to generate a file.',
        product: 'ACCOUNT_A',
        categorySuggestion: 'usage_general_help',
        handlingStatusSuggestion: 'pending_verification',
        scenario: 'how_to_use',
        riskLevel: 'low',
        sourceSubject: 'How to create files?',
    });

    assert.equal(candidate.candidateType, 'knowledge');
    assert.deepEqual(candidate.sourceEmailIds, [1, 2]);
    assert.equal(candidate.categorySuggestion, 'usage_general_help');
    assert.equal(candidate.status, 'candidate');
    assert.equal(candidate.metadata.sourceSubject, 'How to create files?');
});

test('v3 learning builds template candidate with template key and variables', () => {
    const candidate = builder.buildTemplateCandidate({
        sourceEmailIds: [3],
        finalBody: 'Hello {{ userName }}, your {{ product }} subscription is active.',
        templateKey: 'account_subscription.active',
        variables: ['userName', 'product'],
    });

    assert.equal(candidate.candidateType, 'template');
    assert.equal(candidate.metadata.templateKey, 'account_subscription.active');
    assert.deepEqual(candidate.metadata.variables, ['userName', 'product']);
});

test('v3 learning fails loudly without final body or source email ids', () => {
    assert.throws(
        () => builder.buildKnowledgeCandidate({ sourceEmailIds: [1] }),
        /finalBody is required/,
    );
    assert.throws(
        () => builder.buildKnowledgeCandidate({ finalBody: 'Answer' }),
        /sourceEmailIds is required/,
    );
});

test('v3 learning builds candidate from feedback context', () => {
    const candidate = builder.buildCandidateFromFeedback({
        emailId: 10,
        finalBody: 'Final human reply',
        originalBody: 'AI draft',
        feedbackType: 'edited_approved',
    }, {
        candidateType: 'knowledge',
        categorySuggestion: 'usage_feature_request',
        scenario: 'feature_question',
    });

    assert.equal(candidate.sourceType, 'auto_reply_feedback');
    assert.deepEqual(candidate.sourceEmailIds, [10]);
    assert.equal(candidate.content, 'Final human reply');
    assert.equal(candidate.metadata.feedbackType, 'edited_approved');
});

test('v3 candidate workflow only reviews candidate status', async () => {
    const candidate = fakeCandidate({ id: 1, status: 'candidate', metadata: {} });
    await workflow.reviewCandidate(candidate, {
        actorId: 9,
        status: 'reviewed',
        reviewNotes: 'usable',
        now: new Date('2026-06-03T00:00:00.000Z'),
    });

    assert.equal(candidate.status, 'reviewed');
    assert.equal(candidate.reviewedBy, 9);
    assert.equal(candidate.metadata.reviewNotes, 'usable');

    await assert.rejects(
        () => workflow.reviewCandidate(fakeCandidate({ id: 2, status: 'reviewed' }), { actorId: 9 }),
        /Only candidate status can be reviewed/,
    );
});

test('v3 candidate workflow does not convert rejected candidates to publish input', () => {
    const rejected = { id: 2, status: 'rejected', candidateType: 'knowledge' };
    assert.throws(
        () => workflow.buildKnowledgeVersionInput(rejected),
        /Only reviewed candidates can be converted/,
    );
});

test('v3 candidate workflow builds draft knowledge version input from reviewed candidate', () => {
    const input = workflow.buildKnowledgeVersionInput({
        id: 4,
        status: 'reviewed',
        candidateType: 'knowledge',
        sourceEmailIds: [1],
        product: 'ACCOUNT_A',
        categorySuggestion: 'usage_general_help',
        scenario: 'how_to_use',
        riskLevel: 'low',
        content: 'Knowledge content',
        contentZh: '知识内容',
        metadata: { sourceSubject: 'Question' },
    }, {
        version: 'kb-20260603-1',
    });

    assert.equal(input.status, 'draft');
    assert.equal(input.version, 'kb-20260603-1');
    assert.deepEqual(input.categoryCondition, { names: ['usage_general_help'] });
    assert.equal(input.sourceRefs[0].id, 4);
});

test('v3 candidate workflow builds draft template input from reviewed candidate', () => {
    const input = workflow.buildTemplateInput({
        id: 5,
        status: 'reviewed',
        candidateType: 'template',
        product: 'ACCOUNT_A',
        scenario: 'how_to_use',
        riskLevel: 'low',
        content: 'Hello {{ userName }}',
        contentZh: '你好 {{ userName }}',
        metadata: {
            templateKey: 'usage_general_help.how_to_use',
            variables: ['userName'],
        },
    });

    assert.equal(input.template.status, 'draft');
    assert.equal(input.template.key, 'usage_general_help.how_to_use');
    assert.equal(input.version.status, 'draft');
    assert.deepEqual(input.version.variables, ['userName']);
});

test('v3 candidate workflow marks reviewed candidates as published with ref', async () => {
    const candidate = fakeCandidate({ id: 8, status: 'reviewed', metadata: {} });
    await workflow.markCandidatePublished(candidate, {
        type: 'AutoReplyKnowledgeVersion',
        id: 20,
    }, {
        actorId: 6,
        now: new Date('2026-06-03T00:00:00.000Z'),
    });

    assert.equal(candidate.status, 'published');
    assert.equal(candidate.publishedBy, 6);
    assert.deepEqual(candidate.publishedRef, { type: 'AutoReplyKnowledgeVersion', id: 20 });

    await assert.rejects(
        () => workflow.markCandidatePublished(fakeCandidate({ id: 9, status: 'candidate' }), { id: 21 }, { actorId: 6 }),
        /Only reviewed candidates can be converted/,
    );
});
