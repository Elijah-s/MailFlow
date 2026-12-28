const test = require('node:test');
const assert = require('node:assert/strict');

const {
    _internal: {
        ANALYSIS_REPORT_SECTION_TITLES,
        buildAnalysisReportTitle,
        buildOverallDedupeStats,
        buildOverviewSection,
        composeAnalysisReport,
        generatePlaceholderAnalysis,
        getDefaultAnalysisPrompt,
        replaceOverviewSection,
    },
} = require('../routes/analytics');

const overview = buildOverviewSection({
    periodLabel: '06.08-06.14',
    comparePeriodLabel: '06.01-06.07',
    currentTotal: 12,
    previousTotal: 8,
    changeRateStr: '+50.00%',
    overallDedupe: {
        current: { uniqueSenders: 10, repeatSenderCount: 2, extraRepeatEmails: 3 },
        previous: { uniqueSenders: 7, repeatSenderCount: 1, extraRepeatEmails: 1 },
    },
});

test('buildOverallDedupeStats counts a sender once across categories', () => {
    const stats = buildOverallDedupeStats([
        { category: 'refund', from: 'user@example.com' },
        { category: 'account', from: 'User Name <USER@example.com>' },
        { category: 'account', from: 'other@example.com' },
    ]);

    assert.deepEqual(stats, {
        uniqueSenders: 2,
        repeatSenderCount: 1,
        extraRepeatEmails: 1,
    });
});

test('buildOverallDedupeStats reports repeat users and the extra emails they send', () => {
    const stats = buildOverallDedupeStats([
        { category: 'refund', from: 'repeat@example.com' },
        { category: 'account', from: 'repeat@example.com' },
        { category: 'usage', from: 'repeat@example.com' },
        { category: 'usage', from: 'once@example.com' },
    ]);

    assert.equal(stats.uniqueSenders, 2);
    assert.equal(stats.repeatSenderCount, 1);
    assert.equal(stats.extraRepeatEmails, 2);
});

test('buildOverviewSection writes the exact overview with overall dedupe', () => {
    assert.equal(overview, `## 1. 数据总览

- 统计周期：06.08-06.14（对比 06.01-06.07）
- 来信：本期 12 封，上期 8 封，变化 +50.00%
- 来信用户（按发件人去重）：本期 10 人，上期 7 人，变化 +42.86%
- 重复来信：本期 2 位用户来信不止一封，多出 3 封（占本期来信 25.0%）`);
});

test('buildOverviewSection omits the dedupe bullets when overall stats are null', () => {
    const text = buildOverviewSection({
        periodLabel: '06.08-06.14',
        comparePeriodLabel: '06.01-06.07',
        currentTotal: 12,
        previousTotal: 8,
        changeRateStr: '+50.00%',
        overallDedupe: null,
    });

    assert.equal(text, `## 1. 数据总览

- 统计周期：06.08-06.14（对比 06.01-06.07）
- 来信：本期 12 封，上期 8 封，变化 +50.00%`);
});

test('buildOverviewSection writes 0.0 percent when the current total is zero', () => {
    const text = buildOverviewSection({
        periodLabel: '06.08-06.14',
        comparePeriodLabel: '06.01-06.07',
        currentTotal: 0,
        previousTotal: 0,
        changeRateStr: '0.00%',
        overallDedupe: {
            current: { uniqueSenders: 0, repeatSenderCount: 0, extraRepeatEmails: 0 },
            previous: { uniqueSenders: 0, repeatSenderCount: 0, extraRepeatEmails: 0 },
        },
    });

    assert.match(text, /（占本期来信 0\.0%）/);
});

test('composeAnalysisReport strips the title, preamble and AI overview section', () => {
    const aiText = `# ALPHA 项目周度用户反馈分析报告

基于您提供的邮件和统计数据，以下是本周报告。

## 1. 数据总览

- 旧的统计周期和数字

## 2. 重点变化

内容二

## 3. 问题类型拆解

内容三

## 4. 需要产品/运营关注的问题

内容四

## 5. 客服侧建议

内容五

> 报告达到长度上限，后面的内容没有生成完。可以点「重新生成」，或在提示词里要求写得更精简。`;

    const composed = composeAnalysisReport('ALPHA', overview, aiText);

    assert.equal(composed, `${buildAnalysisReportTitle('ALPHA')}\n\n${overview}\n\n## 2. 重点变化

内容二

## 3. 问题类型拆解

内容三

## 4. 需要产品/运营关注的问题

内容四

## 5. 客服侧建议

内容五

> 报告达到长度上限，后面的内容没有生成完。可以点「重新生成」，或在提示词里要求写得更精简。`);
    assert.match(composed, /报告达到长度上限/);
    assert.ok(composed.endsWith('写得更精简。'));
});

test('composeAnalysisReport keeps sections 2-5 when the AI starts directly at section 2', () => {
    const aiText = `## 2. 重点变化

内容二

## 5. 客服侧建议

内容五`;

    const composed = composeAnalysisReport('GammaApp', overview, aiText);

    assert.equal(composed, `${buildAnalysisReportTitle('GammaApp')}\n\n${overview}\n\n## 2. 重点变化

内容二

## 5. 客服侧建议

内容五`);
});

test('replaceOverviewSection replaces a plain ## overview section and keeps the rest', () => {
    const text = `# 标题

## 1. 数据总览

- 旧内容

## 2. 重点变化

正文`;

    assert.equal(
        replaceOverviewSection(text, overview),
        `# 标题

${overview}

## 2. 重点变化

正文`,
    );
});

test('replaceOverviewSection replaces a bold ### overview section', () => {
    const text = `# 标题

### **1. 数据总览**

- 旧内容

## 2. 重点变化

正文`;

    assert.equal(
        replaceOverviewSection(text, overview),
        `# 标题

${overview}

## 2. 重点变化

正文`,
    );
});

test('replaceOverviewSection leaves text without an overview section unchanged', () => {
    const text = '# 标题\n\n## 2. 重点变化\n\n正文';

    assert.equal(replaceOverviewSection(text, overview), text);
});

test('the default prompt does not ask the AI to write section 1', () => {
    const prompt = getDefaultAnalysisPrompt({ email: 'contact@alpha.example.com' });

    assert.doesNotMatch(prompt, /## 1\. 数据总览/);
    assert.match(prompt, /第 1 节“数据总览”和报告标题由系统自动生成，你不要写，直接从 `## 2\. 重点变化` 开始。/);
    for (const title of ANALYSIS_REPORT_SECTION_TITLES.slice(1)) {
        assert.match(prompt, new RegExp(`## ${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
});

test('the placeholder report still contains all five headings with an overview', () => {
    const report = generatePlaceholderAnalysis(
        'GammaApp',
        '06.08-06.14',
        12,
        8,
        '+50.00%',
        [{ displayName: '账号', current: 4, previous: 2, arrow: '↑', change: '+100.0' }],
        overview,
    );

    for (const title of ANALYSIS_REPORT_SECTION_TITLES) {
        assert.match(report, new RegExp(`## ${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
    assert.match(report, /## 1\. 数据总览\n\n- 统计周期：06\.08-06\.14（对比 06\.01-06\.07）/);
});
