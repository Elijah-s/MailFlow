const test = require('node:test');
const assert = require('node:assert/strict');
const { AiProviderBusyError } = require('../services/aiProviderGateway');

const {
    _internal: {
        ANALYSIS_REPORT_SECTION_TITLES,
        buildAnalysisReportTitle,
        generateAnalysisAiResponse,
        generatePlaceholderAnalysis,
        getAccountLabel,
        getDefaultAnalysisPrompt,
        selectAnalysisPromptTemplate,
    },
} = require('../routes/analytics');

function expectedHeadings(accountLabel) {
    return [
        buildAnalysisReportTitle(accountLabel),
        ...ANALYSIS_REPORT_SECTION_TITLES.map(title => `## ${title}`),
    ];
}

test('default analytics prompt keeps the same top-level structure for generic accounts', () => {
    const accountAPrompt = getDefaultAnalysisPrompt({ email: 'contact@example.com' });
    const accountCPrompt = getDefaultAnalysisPrompt({ email: 'support@example-c.test' });

    for (const heading of expectedHeadings('${accountLabel}')) {
        assert.match(accountAPrompt, new RegExp(heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        assert.match(accountCPrompt, new RegExp(heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }

    assert.match(accountAPrompt, /EXAMPLE/);
    assert.match(accountCPrompt, /EXAMPLE-C/);
});

test('analytics account label prefers externalCode over email-derived label', () => {
    const account = { email: 'support@example-c.test', externalCode: 'ACCOUNT_C' };

    assert.equal(getAccountLabel(account), 'ACCOUNT_C');

    const prompt = getDefaultAnalysisPrompt(account);
    assert.match(prompt, /ACCOUNT_C/);
    assert.doesNotMatch(prompt, /EXAMPLE-C/);
});

test('placeholder analytics report uses the unified top-level structure', () => {
    const report = generatePlaceholderAnalysis('Account C', '06.08-06.14', 12, 8, '+50.00%', [
        { displayName: '账号', current: 4, previous: 2, arrow: '↑', change: '+100.0' },
    ]);

    for (const heading of expectedHeadings('Account C')) {
        assert.match(report, new RegExp(heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
});

test('custom analytics prompt still takes precedence over default prompt', () => {
    const result = selectAnalysisPromptTemplate(
        { customPrompts: { 1: 'CUSTOM PROMPT' } },
        1,
        { email: 'contact@example.com' },
    );

    assert.equal(result, 'CUSTOM PROMPT');
});

test('generateAnalysisAiResponse keeps placeholder 200-style payload on admitted provider failure', async () => {
    const response = await generateAnalysisAiResponse({
        candidates: [{ provider: { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com', models: ['m1'] }, model: 'm1' }],
        aiPrompt: 'prompt',
        accountLabel: 'EXAMPLE',
        periodLabel: '06.01-06.07',
        currentTotal: 10,
        previousTotal: 8,
        changeRateStr: '+25.00%',
        categoryList: [],
        reportSnapshot: { currentTotal: 10, previousTotal: 8, changeRate: '+25.00%' },
        snapshotMeta: { generatedAt: '2026-06-22T00:00:00.000Z' },
        runFeature: async () => {
            throw new Error('AI API error: 500');
        },
    });

    assert.equal(response.aiGenerated, false);
    assert.match(response.error, /AI 服务暂时不可用/);
});

test('generateAnalysisAiResponse rethrows busy so route can return 503', async () => {
    await assert.rejects(
        () => generateAnalysisAiResponse({
            candidates: [{ provider: { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com', models: ['m1'] }, model: 'm1' }],
            aiPrompt: 'prompt',
            accountLabel: 'EXAMPLE',
            periodLabel: '06.01-06.07',
            currentTotal: 10,
            previousTotal: 8,
            changeRateStr: '+25.00%',
            categoryList: [],
            reportSnapshot: { currentTotal: 10, previousTotal: 8, changeRate: '+25.00%' },
            snapshotMeta: { generatedAt: '2026-06-22T00:00:00.000Z' },
            runFeature: async () => {
                throw new AiProviderBusyError({
                    feature: 'analytics_report',
                    lane: 'manual_analysis',
                    reason: 'busy',
                });
            },
        }),
        err => {
            assert.equal(err.code, 'AI_PROVIDER_BUSY');
            return true;
        }
    );
});
