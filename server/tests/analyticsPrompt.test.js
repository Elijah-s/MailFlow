const test = require('node:test');
const assert = require('node:assert/strict');
const { AiProviderBusyError } = require('../services/aiProviderGateway');

const {
    _internal: {
        ANALYSIS_REPORT_SECTION_TITLES,
        buildAnalysisReportTitle,
        generateAnalysisAiResponse,
        generatePlaceholderAnalysis,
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

test('default analytics prompt starts the AI structure at section 2', () => {
    const alphaPrompt = getDefaultAnalysisPrompt({ email: 'contact@alpha.example.com' });
    const betaPrompt = getDefaultAnalysisPrompt({ email: 'support@beta.example.com' });

    for (const title of ANALYSIS_REPORT_SECTION_TITLES.slice(1)) {
        const heading = `## ${title}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(alphaPrompt, new RegExp(heading));
        assert.match(betaPrompt, new RegExp(heading));
    }

    assert.doesNotMatch(alphaPrompt, /## 1\. 数据总览/);
    assert.doesNotMatch(betaPrompt, /## 1\. 数据总览/);
    assert.match(alphaPrompt, /第 1 节“数据总览”和报告标题由系统自动生成/);
    assert.match(alphaPrompt, /ALPHA/);
    assert.match(betaPrompt, /BETA/);
});

test('placeholder analytics report uses the unified top-level structure', () => {
    const report = generatePlaceholderAnalysis('BETA', '06.08-06.14', 12, 8, '+50.00%', [
        { displayName: '账号', current: 4, previous: 2, arrow: '↑', change: '+100.0' },
    ]);

    for (const heading of expectedHeadings('BETA')) {
        assert.match(report, new RegExp(heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
});

test('custom analytics prompt still takes precedence over default prompt', () => {
    const result = selectAnalysisPromptTemplate(
        { customPrompts: { 1: 'CUSTOM PROMPT' } },
        1,
        { email: 'contact@alpha.example.com' },
    );

    assert.equal(result, 'CUSTOM PROMPT');
});

test('generateAnalysisAiResponse keeps placeholder 200-style payload on admitted provider failure', async () => {
    const response = await generateAnalysisAiResponse({
        candidates: [{ provider: { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com', models: ['m1'] }, model: 'm1' }],
        aiPrompt: 'prompt',
        accountLabel: 'ALPHA',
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
            accountLabel: 'ALPHA',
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

function streamReport({ text, finishReason }) {
    const encoder = new TextEncoder();
    const lines = [
        `data: ${JSON.stringify({ model: 'm1', choices: [{ delta: { content: text } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`,
        'data: [DONE]\n\n',
    ];
    return { ok: true, body: (async function* chunks() { for (const line of lines) yield encoder.encode(line); })() };
}

async function generateWithStream(stream, overviewMarkdown) {
    const requests = [];
    const response = await generateAnalysisAiResponse({
        candidates: [{ provider: { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com', models: ['m1'] }, model: 'm1' }],
        aiPrompt: 'prompt', accountLabel: 'ALPHA', periodLabel: '06.01-06.07', currentTotal: 10, previousTotal: 8, changeRateStr: '+25.00%',
        categoryList: [], overviewMarkdown, reportSnapshot: {}, snapshotMeta: {},
        runFeature: async (_feature, options) => options.run({ provider: options.candidates?.[0]?.provider || { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com' }, model: 'm1' }),
        fetchImpl: async (_url, init) => { requests.push(JSON.parse(init.body)); return stream; },
    });
    return { response, requests };
}

test('an empty AI body cannot become a successful report through the system overview or length note', async () => {
    for (const text of ['  \n', '## 1. 数据总览\n只有概览', '生成分析失败，请重试。']) {
        const { response } = await generateWithStream(streamReport({ text, finishReason: 'length' }), '系统概览');
        assert.equal(response.aiGenerated, false);
        assert.match(response.error, /内容为空/);
    }
});

test('analysis report asks for a long enough answer and marks a length cut-off', async () => {
    const overview = '## 1. 数据总览\n\n- 系统生成的概览';
    const { response, requests } = await generateWithStream(streamReport({ text: '## 报告\n正文', finishReason: 'length' }), overview);
    assert.equal(requests[0].max_tokens, 8192);
    assert.equal(response.aiGenerated, true);
    assert.equal(response.analysis, `# ALPHA 项目周度用户反馈分析报告\n\n${overview}\n\n## 报告\n正文\n\n> 报告达到长度上限，后面的内容没有生成完。可以点「重新生成」，或在提示词里要求写得更精简。`);
    assert.match(response.analysis, /报告达到长度上限/);
});

test('a complete analysis report is composed with the system overview', async () => {
    const overview = '## 1. 数据总览\n\n- 系统生成的概览';
    const { response } = await generateWithStream(streamReport({ text: '# 旧标题\n\n## 2. 重点变化\n完整正文', finishReason: 'stop' }), overview);
    assert.equal(response.analysis, `# ALPHA 项目周度用户反馈分析报告\n\n${overview}\n\n## 2. 重点变化\n完整正文`);
});

test('every analysis report gets the plain-language writing rules, custom prompts included', async () => {
    const requests = [];
    await generateAnalysisAiResponse({
        candidates: [{ provider: { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com', models: ['m1'] }, model: 'm1' }],
        aiPrompt: 'CUSTOM PROMPT', accountLabel: 'ALPHA', periodLabel: '06.01-06.07', currentTotal: 10, previousTotal: 8, changeRateStr: '+25.00%',
        categoryList: [], reportSnapshot: {}, snapshotMeta: {},
        runFeature: async (_feature, options) => options.run({ provider: { id: 'p1', apiKey: 'k', baseUrl: 'https://example.com' }, model: 'm1' }),
        fetchImpl: async (_url, init) => { requests.push(JSON.parse(init.body)); return streamReport({ text: '报告', finishReason: 'stop' }); },
    });
    const [system, user] = requests[0].messages;
    assert.equal(system.role, 'system');
    assert.match(system.content, /不替产品、运营设计具体方案/);
    assert.match(system.content, /不写任何政策、时效、价格、权益、退款或补偿承诺/);
    assert.match(system.content, /不用术语/);
    assert.match(system.content, /报告标题和第 1 节“数据总览”由系统生成，不要输出。/);
    assert.match(system.content, /页面上已有按问题类型逐类列出封数、人数的统计表，报告里不要再画逐类数量对比表；需要时只引用个别数字。/);
    assert.equal(user.content, 'CUSTOM PROMPT');
});

test('each business line gets a generic domain-derived prompt context without hardcoded products', () => {
    const gamma = getDefaultAnalysisPrompt({ email: 'support@gamma.example.com' });
    const delta = getDefaultAnalysisPrompt({ email: 'support@delta.example.com' });
    assert.match(gamma, /GAMMA 业务线/);
    assert.match(delta, /DELTA 业务线/);
});
