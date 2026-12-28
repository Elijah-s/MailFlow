const test = require('node:test');
const assert = require('node:assert/strict');
const { createCatalog, outline } = require('../services/knowledgeQa/catalog');

test('outline lists question headings without the generated summary', () => {
    assert.equal(outline('12-ALPHA-studio.md', '# ALPHA · studio\n## 玩法有哪些\n正文\n### 能翻译吗\n# Summary\n## Summary\n'), '12-ALPHA-studio：玩法有哪些；能翻译吗');
});

test('catalog caches per knowledge base, skips unparsed documents and degrades to empty on failure', async () => {
    let clock = 0;
    let lists = 0;
    const client = {
        listDocuments: async ({ knowledgeBaseId }) => {
            lists += 1;
            if (knowledgeBaseId === 'down') throw new Error('offline');
            return [{ knowledgeId: '2', fileName: 'b.md', parseStatus: 'completed' }, { knowledgeId: '1', fileName: 'a.md', parseStatus: 'completed' },
                { knowledgeId: '3', fileName: 'c.md', parseStatus: 'processing' }];
        },
        downloadDocument: async ({ knowledgeId }) => `## 问题${knowledgeId}`,
    };
    const catalog = createCatalog({ client, now: () => clock, logger: { warn() {} } });
    assert.equal(await catalog.get(['kb', 'down']), 'a：问题1\nb：问题2');
    assert.equal(await catalog.get(['kb']), 'a：问题1\nb：问题2');
    assert.equal(lists, 2);
    clock = 10 * 60 * 1000;
    await catalog.get(['kb']);
    assert.equal(lists, 3);
});

test('100 documents reuse versions, handle deletion and limit concurrent downloads',async()=>{
    let clock=0, calls=0, active=0, peak=0;
    const docs=Array.from({length:100},(_,i)=>({knowledgeId:String(i),fileName:'doc'+i,updatedAt:'v1'}));
    const catalog=createCatalog({now:()=>clock,client:{listDocuments:async()=>docs,downloadDocument:async()=>{
        calls++; peak=Math.max(peak,++active); await new Promise(resolve=>setImmediate(resolve)); active--; return '## heading';
    }}});
    await catalog.get(['kb']);assert.equal(calls,100);assert.equal(peak,3);
    clock+=301000;await catalog.get(['kb']);assert.equal(calls,100);
    docs[0].updatedAt='v2';docs.pop();clock+=301000;
    assert.doesNotMatch(await catalog.get(['kb']),/doc99：/);assert.equal(calls,101);
});
test('aborting one waiter does not cancel another, invalidation rejects obsolete content',async()=>{
    let release,signal;
    const catalog=createCatalog({client:{listDocuments:async()=>[{knowledgeId:'doc',fileName:'A'}],
        downloadDocument:opts=>{signal=opts.signal;return new Promise(resolve=>{release=resolve;});}}});
    const first=new AbortController();
    const a=catalog.get(['kb'],first.signal), b=catalog.get(['kb']);
    await new Promise(resolve=>setImmediate(resolve));
    first.abort();await assert.rejects(a,{name:'AbortError'});assert.equal(signal.aborted,false);
    release('## heading');assert.equal(await b,'A：heading');
    catalog.clear(); const c=catalog.get(['kb']);await new Promise(resolve=>setImmediate(resolve));
    catalog.clear('kb');assert.equal(signal.aborted,true);release('## obsolete');assert.equal(await c,'');
});

test('expandChunks restores full markdown section with parent ## preamble, deduplicates, and leaves official-site chunks untouched', async () => {
    const manualMd = [
        '# 退款与版权手册',
        '## 退款政策',
        '适用范围：仅适用于网页版订阅；Apple/Google 渠道需在对应应用商店申请。',
        '### 7 天内退款',
        '订阅后 7 天内且未使用超过 100 积分可申请全额退款。',
        '例外情况：年付促销套餐按已使用月份扣除差价。',
        '### 超过 7 天退款',
        '超过 7 天原则上不支持退款，可提供挽留方案。',
        '## Summary',
        '摘要内容不应被索引。',
    ].join('\n\n');
    const officialMd = '## 官网宣传\n\n随时取消订阅。';
    const catalog = createCatalog({
        client: {
            listDocuments: async () => [
                { knowledgeId: 'doc-manual', fileName: '01-退款手册.md', parseStatus: 'completed', updatedAt: 'v1' },
                { knowledgeId: 'doc-web', fileName: '官网-价格说明.md', parseStatus: 'completed', updatedAt: 'v1' },
            ],
            downloadDocument: async ({ knowledgeId }) => (knowledgeId === 'doc-manual' ? manualMd : officialMd),
        },
    });

    await catalog.get(['kb-1']);
    const expanded = await catalog.expandChunks([
        { id: 'c1', knowledgeId: 'doc-manual', knowledgeBaseId: 'kb-1', title: '01-退款手册.md', content: '订阅后 7 天内且未使用超过 100 积分可申请全额退款。', score: 0.82, matchedQuestionIds: ['q1'] },
        { id: 'c2', knowledgeId: 'doc-manual', knowledgeBaseId: 'kb-1', title: '01-退款手册.md', content: '例外情况：年付促销套餐按已使用月份扣除差价。', score: 0.70, matchedQuestionIds: ['q2'] },
        { id: 'c3', knowledgeId: 'doc-web', knowledgeBaseId: 'kb-1', title: '官网-价格说明.md', content: '随时取消订阅。', score: 0.90, matchedQuestionIds: ['q1'] },
    ], ['kb-1']);

    assert.equal(expanded.length, 2);
    const manual = expanded.find(item => item.knowledgeId === 'doc-manual');
    assert.equal(manual.expanded, true);
    assert.equal(manual.sectionHeading, '退款政策 / 7 天内退款');
    assert.match(manual.content, /仅适用于网页版订阅；Apple\/Google 渠道/);
    assert.match(manual.content, /例外情况：年付促销套餐/);
    assert.deepEqual(manual.matchedQuestionIds, ['q1', 'q2']);
    assert.equal(manual.score, 0.82);

    const web = expanded.find(item => item.knowledgeId === 'doc-web');
    assert.equal(web.expanded, false);
    assert.equal(web.isOfficialSite, true);
    assert.equal(web.content, '随时取消订阅。');
});

test('trimSectionSmart keeps heading, anchor paragraph and condition paragraphs within soft limit without losing context', () => {
    const { parseSections, trimSectionSmart } = require('../services/knowledgeQa/catalog');
    const longFiller = '这是普通补充说明段落，用于模拟超长章节里的非关键细节内容。'.repeat(25);
    const md = [
        '## 商业版权',
        '前提条件：仅限付费订阅期间生成的作品。',
        '### 取消订阅后的版权',
        '核心结论：订阅期内生成的作品在取消订阅后仍可永久商用。',
        longFiller,
        longFiller,
        '例外情况：免费试用账号生成的作品不具备任何商业授权。',
        '操作步骤：1. 登录网页版 2. 点击项目右侧三个点下载版权证书。',
    ].join('\n\n');
    const parsed = parseSections('版权.md', md);
    const trimmed = trimSectionSmart(parsed.sections[0], parsed.preambles, ['订阅期内生成的作品在取消订阅后仍可永久商用。'], 1000);
    assert.ok(trimmed);
    assert.equal(trimmed.truncated, true);
    assert.ok(trimmed.text.length <= 1000);
    assert.match(trimmed.text, /前提条件：仅限付费订阅期间/);
    assert.match(trimmed.text, /订阅期内生成的作品在取消订阅后仍可永久商用/);
    assert.match(trimmed.text, /例外情况：免费试用账号/);
    assert.match(trimmed.text, /操作步骤：1\. 登录网页版/);
});

test('catalog handles B4/I3/I7 edge cases: tail hit in >2500-char paragraph, >450-char preamble, multi-anchor, duplicate headings, cross-section clause, code fence, cross-KB isolation, mismatched id, images and shared preamble memory', async () => {
    const { parseSections, trimSectionSmart } = require('../services/knowledgeQa/catalog');

    // 1) Fenced code block headings are ignored.
    assert.equal(outline('code.md', '## 真实章节\n```md\n## 代码内假标题\n```\n### 真实子节'), 'code：真实章节；真实子节');

    // 2) Shared parent preamble avoids memory amplification across 100 subsections.
    const longPreamble = '父级通用前提：仅适用于网页端付费会员，移动端需走应用商店流程。'.repeat(18);
    const manySubsections = Array.from({ length: 100 }, (_, i) => `### 子问题 ${i + 1}\n这是第 ${i + 1} 条简短规则说明。`).join('\n\n');
    const bigParsed = parseSections('big.md', `## 统一政策\n\n${longPreamble}\n\n${manySubsections}`);
    assert.equal(bigParsed.preambles.length, 1);
    assert.ok(bigParsed.totalChars < 20000);

    // 3) Single >2500-char paragraph with hit at tail + >450-char single-paragraph parent preamble.
    const tailHit = '关键例外条款：企业定制发票必须在付款后 15 个工作日内申请。';
    const hugePara = `${'背景介绍文字说明。'.repeat(280)}${tailHit}`;
    const tailParsed = parseSections('tail.md', `## 发票规则\n\n${longPreamble}\n\n### 企业发票\n\n${hugePara}`);
    const tailTrimmed = trimSectionSmart(tailParsed.sections[0], tailParsed.preambles, [tailHit], 1600);
    assert.ok(tailTrimmed);
    assert.equal(tailTrimmed.truncated, true);
    assert.match(tailTrimmed.text, /父级通用前提/);
    assert.match(tailTrimmed.text, /企业定制发票必须在付款后 15 个工作日内申请/);

    // 4) Duplicate ## headings stay distinct; cross-section short clause falls back; mismatched knowledgeId does not fall back to filename; cross-KB chunk is not expanded; original resource:// images survive.
    const refA = 'resource://aaaaaaaaaaaaaaaaaaaaaa';
    const docMd = [
        '## 常见规则',
        '第一处常见规则：下载格式支持 PDF 和 CSV。',
        '## 常见规则',
        '第二处常见规则：年度套餐支持按月发放积分。',
        '## 退款说明',
        `基础退款说明 ![](${refA})`,
        '## 特殊例外',
        '不允许退款',
    ].join('\n\n');
    const listedKbs = [];
    const catalog = createCatalog({
        client: {
            listDocuments: async ({ knowledgeBaseId }) => {
                listedKbs.push(knowledgeBaseId);
                return [{ knowledgeId: 'doc-1', fileName: '手册.md', parseStatus: 'completed', updatedAt: 'v1' }];
            },
            downloadDocument: async () => docMd,
        },
    });
    const out = await catalog.expandChunks([
        { id: 'c1', knowledgeId: 'doc-1', knowledgeBaseId: 'kb-a', title: '手册.md', content: '第一处常见规则：下载格式支持 PDF 和 CSV。', score: 0.9, matchedQuestionIds: ['q1'] },
        { id: 'c2', knowledgeId: 'doc-1', knowledgeBaseId: 'kb-a', title: '手册.md', content: '第二处常见规则：年度套餐支持按月发放积分。', score: 0.85, matchedQuestionIds: ['q2'] },
        { id: 'c3', knowledgeId: 'doc-1', knowledgeBaseId: 'kb-a', title: '手册.md', content: '基础退款说明\n不允许退款', score: 0.8, matchedQuestionIds: ['q3'] },
        { id: 'c4', knowledgeId: 'doc-old', knowledgeBaseId: 'kb-a', title: '手册.md', content: '第一处常见规则：下载格式支持 PDF 和 CSV。', score: 0.8, matchedQuestionIds: ['q4'] },
        { id: 'c5', knowledgeId: 'doc-b', knowledgeBaseId: 'kb-b', title: '手册.md', content: '其他库片段内容很长足够匹配', score: 0.8, matchedQuestionIds: ['q5'] },
    ], ['kb-a']);

    assert.deepEqual(listedKbs, ['kb-a']);
    // Duplicate ## headings stayed two distinct expanded sections.
    assert.equal(out.filter(c => c.expanded).length, 2);
    // Cross-section chunk containing short clause "不允许退款" fell back to raw chunk (not dropped!).
    const cross = out.find(c => c.id === 'c3');
    assert.equal(cross.expanded, false);
    assert.match(cross.content, /不允许退款/);
    // Mismatched knowledgeId never fell back to filename.
    assert.equal(out.find(c => c.id === 'c4').expanded, false);
    // Defense-in-depth allowlist: unbound kb-b chunk is dropped completely (never passed through as raw).
    assert.equal(out.find(c => c.id === 'c5'), undefined);
});

test('P0.1 contiguous source-span expansion handles doc headers, 2-5 short Q&As, injected headers, cross-parent h3, Summary guard, and 4-image split', async () => {
    const ref1 = 'resource://1111111111111111111111';
    const ref2 = 'resource://2222222222222222222222';
    const ref3 = 'resource://3333333333333333333333';
    const ref4 = 'resource://4444444444444444444444';
    const ref5 = 'resource://5555555555555555555555';

    // Synthetic 11-Q&A manual (~2050 chars total) with doc title + source metadata, mirroring live ALPHA copyright manual.
    const qaSections = Array.from({ length: 11 }, (_, i) => (
        `## 问题 ${i + 1}：商业授权规则第 ${i + 1} 项说明\n\n`
        + `结论 ${i + 1}：付费订阅期间生成的作品支持商业用途，前提条件是严格遵守第 ${i + 1} 项条款并保留有效订阅记录；`
        + `免费试用账号生成的作品不适用本商业授权，且不可转让或转授权给未经书面许可的第三方平台使用。`
    ));
    const manualMd = [
        '# 09-ALPHA-版权与企业授权证书',
        '> 来源：客服内部手册',
        '> 适用范围：仅适用于付费订阅用户，免费用户不享有商业授权。',
        ...qaSections,
        '## Summary',
        '自动摘要不应被跨越或索引。',
    ].join('\n\n');

    const crossParentMd = [
        '# 多级政策手册',
        '## 退款规则',
        '总前提：仅适用于网页端直接购买的订阅，App Store / Google Play 需在应用商店申请。',
        '### 7 天内退款',
        `满足条件可申请全额退款 ![](${ref1}) ![](${ref2}) ![](${ref3})`,
        '### 超过 7 天',
        `超过 7 天不支持退款，可提供挽留方案 ![](${ref4}) ![](${ref5})`,
        '## 取消订阅',
        '在账户设置中关闭自动续费即可停止下期扣款。',
    ].join('\n\n');

    const catalog = createCatalog({
        client: {
            listDocuments: async () => [
                { knowledgeId: 'doc-short', fileName: '09-ALPHA-版权与企业授权证书.md', parseStatus: 'completed', updatedAt: 'v1' },
                { knowledgeId: 'doc-multi', fileName: '02-多级手册.md', parseStatus: 'completed', updatedAt: 'v1' },
            ],
            downloadDocument: async ({ knowledgeId }) => (knowledgeId === 'doc-short' ? manualMd : crossParentMd),
        },
    });

    // 1) Sliding 500/650/800-char windows (step 50) across the 11-Q&A doc: every window fitting 2000 chars expands cleanly!
    const bodyWithoutSummary = manualMd.slice(0, manualMd.indexOf('## Summary')).trim();
    const windows = [];
    for (const winSize of [500, 650, 800]) {
        for (let offset = 0; offset + winSize <= bodyWithoutSummary.length; offset += 50) {
            windows.push({
                id: `w-${winSize}-${offset}`,
                knowledgeId: 'doc-short',
                knowledgeBaseId: 'kb-1',
                title: '09-ALPHA-版权与企业授权证书.md',
                content: bodyWithoutSummary.slice(offset, offset + winSize),
                score: 0.8,
                matchedQuestionIds: ['q1'],
            });
        }
    }
    assert.ok(windows.length >= 30);
    for (const w of windows) {
        const [item] = await catalog.expandChunks([w], ['kb-1']);
        assert.equal(item.expanded, true, `window ${w.id} should expand cleanly`);
        assert.ok(item.content.length <= 2000);
        assert.doesNotMatch(item.content, /自动摘要不应被跨越/);
    }

    // 2) Mid-doc chunk with provable injected doc header expands Q4-Q5 AND retains doc-level applicability condition.
    const midStart = manualMd.indexOf('## 问题 4');
    const midEnd = manualMd.indexOf('## 问题 6');
    const injectedChunk = `# 09-ALPHA-版权与企业授权证书\n> 来源：客服内部手册\n\n${manualMd.slice(midStart, midEnd - 20)}`;
    const [injectedOut] = await catalog.expandChunks([{
        id: 'inj-1',
        knowledgeId: 'doc-short',
        knowledgeBaseId: 'kb-1',
        title: '09-ALPHA-版权与企业授权证书.md',
        content: injectedChunk,
        score: 0.85,
        matchedQuestionIds: ['q1'],
    }], ['kb-1']);
    assert.equal(injectedOut.expanded, true);
    assert.match(injectedOut.content, /仅适用于付费订阅用户/);
    assert.match(injectedOut.content, /结论 4：/);
    assert.match(injectedOut.content, /结论 5：.*未经书面许可的第三方平台/);
    assert.doesNotMatch(injectedOut.content, /结论 1：/);

    // 3) Chunk crossing from h3 ("超过 7 天") into next h2 ("取消订阅") prepends parent ## 退款规则 preamble once.
    const crossSlice = crossParentMd.slice(crossParentMd.indexOf('超过 7 天不支持退款'), crossParentMd.indexOf('关闭自动续费') + 6);
    const [crossOut] = await catalog.expandChunks([{
        id: 'cp-1',
        knowledgeId: 'doc-multi',
        knowledgeBaseId: 'kb-1',
        title: '02-多级手册.md',
        content: crossSlice,
        score: 0.88,
        matchedQuestionIds: ['q1'],
    }], ['kb-1']);
    assert.equal(crossOut.expanded, true);
    assert.match(crossOut.content, /总前提：仅适用于网页端直接购买的订阅/);
    assert.match(crossOut.content, /超过 7 天不支持退款/);
    assert.match(crossOut.content, /停止下期扣款/);

    // 4) Two chunks hitting same span whose combined original images exceed 4 are NOT merged so no original image is evicted.
    const [imgOut1, imgOut2] = await catalog.expandChunks([
        { id: 'i1', knowledgeId: 'doc-multi', knowledgeBaseId: 'kb-1', title: '02-多级手册.md', content: `满足条件可申请全额退款 ![](${ref1}) ![](${ref2}) ![](${ref3})\n\n### 超过 7 天\n\n超过 7 天不支持退款`, score: 0.9, matchedQuestionIds: ['q1'] },
        { id: 'i2', knowledgeId: 'doc-multi', knowledgeBaseId: 'kb-1', title: '02-多级手册.md', content: `满足条件可申请全额退款\n\n### 超过 7 天\n\n超过 7 天不支持退款，可提供挽留方案 ![](${ref4}) ![](${ref5})`, score: 0.8, matchedQuestionIds: ['q2'] },
    ], ['kb-1']);
    assert.ok(imgOut1 && imgOut2);
    assert.deepEqual(imgOut1.extraImages, [ref1, ref2, ref3]);
    assert.deepEqual(imgOut2.extraImages, [ref4, ref5]);

    // 5) Chunk touching ## Summary is never expanded across excluded section.
    const summaryTouch = manualMd.slice(manualMd.indexOf('结论 11：'));
    const [sumOut] = await catalog.expandChunks([{
        id: 'sum-1',
        knowledgeId: 'doc-short',
        knowledgeBaseId: 'kb-1',
        title: '09-ALPHA-版权与企业授权证书.md',
        content: summaryTouch,
        score: 0.7,
        matchedQuestionIds: ['q1'],
    }], ['kb-1']);
    assert.equal(sumOut.expanded, false);
});

test('policyRules high-confidence deprecated detection avoids false positives on legacy/migration/replacement wording', () => {
    const { isDeprecatedTitle, isDeprecatedDocHeader, isDeprecatedDocument } = require('../services/knowledgeQa/policyRules');

    // Positive title detections
    for (const title of [
        '01-已废弃-退款政策.md',
        '[已作废] 订阅说明.md',
        '【已停用】旧方案.md',
        '03-refund_deprecated.md',
        '04-billing-obsolete.md',
        '废弃/老流程.md',
    ]) {
        assert.equal(isDeprecatedTitle(title), true, `should detect deprecated title: ${title}`);
    }

    // Negative title detections (must NOT treat legacy/old/v1/migration/comparison alone as deprecated)
    for (const title of [
        '02-新旧版退款规则对照.md',
        '03-历史订单迁移指南.md',
        '04-legacy-v1-compatibility.md',
        '05-old-vs-new-pricing.md',
        '06-替代旧流程说明.md',
        '07-非废弃规则.md',
    ]) {
        assert.equal(isDeprecatedTitle(title), false, `must not false-positive title: ${title}`);
    }

    // Doc header detections
    assert.equal(isDeprecatedDocHeader('# 退款政策\n> 文档状态：已废弃（请见新版）\n\n## 规则\n内容'), true);
    assert.equal(isDeprecatedDocHeader('# Refund\n> Status: deprecated\n\n## Rules'), true);
    assert.equal(isDeprecatedDocHeader('# 退款手册\n> 注意：本手册已停用，不再适用。\n\n## 说明'), true);
    assert.equal(isDeprecatedDocHeader('# Refund Guide\nThis document is obsolete and replaced by v2.\n\n## Details'), true);

    // Header false-positive guards: replacement sentence, negated status, or statement after first ## heading
    assert.equal(isDeprecatedDocHeader('# 新版退款手册\n> 本文档替代已废弃的旧规则，请以本文档为准。\n\n## 规则'), false);
    assert.equal(isDeprecatedDocHeader('# Refund Policy v2\n> This document replaces the deprecated v1 policy.\n\n## Rules'), false);
    assert.equal(isDeprecatedDocHeader('# 退款手册\n> 本文档未废弃，继续有效。\n\n## 规则'), false);
    assert.equal(isDeprecatedDocHeader('# 退款手册\n> 适用产品：ALPHA\n\n## 历史说明\n本文档已废弃仅作为示例文本出现'), false);

    assert.equal(isDeprecatedDocument('01-已废弃-退款.md', '## 正常正文'), true);
    assert.equal(isDeprecatedDocument('01-退款.md', '> 状态：已作废\n## 正常正文'), true);
    assert.equal(isDeprecatedDocument('01-退款.md', '> 适用产品：ALPHA\n## 正常正文'), false);
});

test('catalog manual-first assembly within 12,000 chars, deprecated exclusion, getMetadata, and 5 single-doc failure transitions', async () => {
    let clock = 0;
    let mode = 'initial';
    let mainListCalls = 0;
    const longHeading = '这是很长的章节标题用于测试一万二千字目录预算不截断单行'.repeat(8); // ~208 chars

    const docsByMode = {
        initial: [
            { knowledgeId: 'm1', fileName: '01-退款手册.md', parseStatus: 'completed', updatedAt: 'v1' },
            { knowledgeId: 'm2', fileName: '02-取消订阅.md', parseStatus: 'completed', updatedAt: 'v1' },
            { knowledgeId: 'dep1', fileName: '03-已废弃-旧退款.md', parseStatus: 'completed', updatedAt: 'v1' },
            { knowledgeId: 'dep2', fileName: '04-头废弃手册.md', parseStatus: 'completed', updatedAt: 'v1' },
            { knowledgeId: 'off1', fileName: '官网-价格说明.md', parseStatus: 'completed', updatedAt: 'v1' },
        ],
        partialFail: [
            // m1 renamed + download fails -> reuses previous.parsed, recomputes title flags/prefix, stale=true
            { knowledgeId: 'm1', fileName: '01-退款手册-重命名.md', parseStatus: 'completed', updatedAt: 'v2' },
            // m2 version changed + download fails -> reuses previous.parsed/line, stale=true
            { knowledgeId: 'm2', fileName: '02-取消订阅.md', parseStatus: 'completed', updatedAt: 'v2' },
            // dep1 deleted -> immediately absent
            // dep2 unchanged healthy -> reused
            { knowledgeId: 'dep2', fileName: '04-头废弃手册.md', parseStatus: 'completed', updatedAt: 'v1' },
            // new1 new doc + download fails -> placeholder, NOT in manualLines/manualDocIds
            { knowledgeId: 'new1', fileName: '05-新文档.md', parseStatus: 'completed', updatedAt: 'v1' },
            // off1 unchanged healthy -> reused
            { knowledgeId: 'off1', fileName: '官网-价格说明.md', parseStatus: 'completed', updatedAt: 'v1' },
        ],
    };

    const catalog = createCatalog({
        now: () => clock,
        logger: { warn() {} },
        client: {
            listDocuments: async () => { mainListCalls += 1; return docsByMode[mode]; },
            downloadDocument: async ({ knowledgeId }) => {
                if (mode === 'partialFail' && ['m1', 'm2', 'new1'].includes(knowledgeId)) {
                    throw new Error('upstream timeout');
                }
                if (knowledgeId === 'm1') return `## 退款条件\n\n订阅后 7 天内可申请全额退款。\n### ${longHeading}\n细节`;
                if (knowledgeId === 'm2') return '## 关闭自动续费\n\n在设置中关闭即可。';
                if (knowledgeId === 'dep1') return '## 旧退款\n\n已废弃内容';
                if (knowledgeId === 'dep2') return '# 头废弃\n> 状态：已作废\n\n## 说明\n不再适用';
                if (knowledgeId === 'off1') return '## 官网价格\n\n随时取消。';
                return '';
            },
        },
    });

    const text1 = await catalog.get(['kb-1']);
    assert.match(text1, /01-退款手册：退款条件/);
    assert.match(text1, /02-取消订阅：关闭自动续费/);
    assert.match(text1, /官网-价格说明：官网价格/);
    assert.doesNotMatch(text1, /已废弃/);
    assert.doesNotMatch(text1, /头废弃/);
    // Manuals appear before official-site lines.
    assert.ok(text1.indexOf('02-取消订阅') < text1.indexOf('官网-价格说明'));

    const meta1 = await catalog.getMetadata(['kb-1']);
    assert.deepEqual(meta1.manualDocIdsByKb.get('kb-1'), ['m1', 'm2']);
    assert.equal(meta1.deprecatedIds.has('dep1'), true);
    assert.equal(meta1.deprecatedIds.has('dep2'), true);
    assert.equal(meta1.staleDocCount, 0);
    assert.equal(meta1.failedDocCount, 0);

    // Defense-in-depth expandChunks drops missing kb, cross-kb, and deprecated chunks (title, header-indexed, and inline chunk header).
    const expanded1 = await catalog.expandChunks([
        { id: 'c-ok', knowledgeId: 'm1', knowledgeBaseId: 'kb-1', title: '01-退款手册.md', content: '订阅后 7 天内可申请全额退款。', score: 0.9, isSupplemental: true },
        { id: 'c-nokb', knowledgeId: 'm1', title: '01-退款手册.md', content: '订阅后 7 天内可申请全额退款。', score: 0.9 },
        { id: 'c-dep2', knowledgeId: 'dep2', knowledgeBaseId: 'kb-1', title: '04-头废弃手册.md', content: '不再适用', score: 0.9 },
        { id: 'c-dep-title', knowledgeId: 'other', knowledgeBaseId: 'kb-1', title: '09-deprecated-rule.md', content: 'old', score: 0.9 },
        { id: 'c-dep-chunk-hdr', knowledgeId: 'm1', knowledgeBaseId: 'kb-1', title: '01-退款手册.md', content: '# 01-退款手册\n> 文档状态：已废弃\n\n## 旧规则', score: 0.95 },
    ], ['kb-1']);
    assert.equal(expanded1.length, 1);
    assert.equal(expanded1[0].id, 'c-ok');
    assert.equal(expanded1[0].expanded, true);
    assert.equal(expanded1[0].isSupplemental, true);

    // Advance past 5-minute TTL into partialFail refresh.
    clock += 301_000;
    mode = 'partialFail';
    const text2 = await catalog.get(['kb-1']);
    assert.match(text2, /01-退款手册-重命名：退款条件/);
    assert.match(text2, /02-取消订阅：关闭自动续费/);
    assert.doesNotMatch(text2, /05-新文档/);
    assert.doesNotMatch(text2, /03-已废弃/);

    const meta2 = await catalog.getMetadata(['kb-1']);
    assert.deepEqual(meta2.manualDocIdsByKb.get('kb-1'), ['m1', 'm2']);
    assert.equal(meta2.deprecatedIds.has('dep1'), false); // deleted
    assert.equal(meta2.deprecatedIds.has('dep2'), true);
    assert.equal(meta2.staleKbCount, 1);
    assert.equal(meta2.staleDocCount, 2);
    assert.equal(meta2.failedDocCount, 1);

    const ver2 = await catalog.getVersion(['kb-1']);
    assert.match(ver2, /m1@stale:v1->v2/);
    assert.match(ver2, /m2@stale:v1->v2/);
    assert.match(ver2, /new1@failed:v1/);

    // Renamed m1 still expands via reused previous.parsed, and failed new1 safely falls back to raw.
    const expanded2 = await catalog.expandChunks([
        { id: 'c-m1', knowledgeId: 'm1', knowledgeBaseId: 'kb-1', title: '01-退款手册-重命名.md', content: '订阅后 7 天内可申请全额退款。', score: 0.85 },
        { id: 'c-new1', knowledgeId: 'new1', knowledgeBaseId: 'kb-1', title: '05-新文档.md', content: '原始片段内容', score: 0.8 },
    ], ['kb-1']);
    assert.equal(expanded2.find(c => c.id === 'c-m1').expanded, true);
    assert.equal(expanded2.find(c => c.id === 'c-new1').expanded, false);

    // Partial failure uses PARTIAL_TTL_MS = 60s (stays cached at +59s, refreshes at +61s rather than waiting 5m).
    const callsAfterPartial = mainListCalls;
    clock += 59_000;
    await catalog.get(['kb-1']);
    assert.equal(mainListCalls, callsAfterPartial);
    clock += 2_000;
    await catalog.get(['kb-1']);
    assert.equal(mainListCalls, callsAfterPartial + 1);

    let listCalls = 0;
    const shortCatalog = createCatalog({
        now: () => clock,
        logger: { warn() {} },
        client: {
            listDocuments: async () => {
                listCalls += 1;
                return [{ knowledgeId: 'f1', fileName: '01-坏文档.md', parseStatus: 'completed', updatedAt: 'v1' }];
            },
            downloadDocument: async () => { throw new Error('all failed'); },
        },
    });
    // All-failed KB (0 usable docs) returns empty text and is NOT cached.
    assert.equal(await shortCatalog.get(['kb-fail']), '');
    assert.equal(await shortCatalog.get(['kb-fail']), '');
    assert.equal(listCalls, 2);
});

test('catalog aborts cleanly while queued in download semaphore and at completion boundary without caching partial results', async () => {
    const resolvers = new Map();
    let listCount = 0;
    const docs = Array.from({ length: 5 }, (_, i) => ({
        knowledgeId: `d${i + 1}`,
        fileName: `0${i + 1}-手册.md`,
        parseStatus: 'completed',
        updatedAt: 'v1',
    }));

    const catalog = createCatalog({
        logger: { warn() {} },
        client: {
            listDocuments: async () => { listCount += 1; return docs; },
            downloadDocument: ({ knowledgeId }) => new Promise(resolve => {
                resolvers.set(knowledgeId, resolve);
            }),
        },
    });

    const controller = new AbortController();
    const pending = catalog.get(['kb-abort'], controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    // 3 downloads active, 2 queued in semaphore.
    assert.equal(resolvers.size, 3);

    // Abort sole waiter -> queued downloads and in-flight controller abort immediately and cache entry is purged.
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });

    // Resolving old promises after abort must NOT poison cache; a fresh call re-lists and succeeds cleanly.
    for (const resolve of resolvers.values()) resolve('## 旧内容');
    resolvers.clear();

    const freshPromise = catalog.get(['kb-abort']);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(listCount, 2);
    // Drain all 5 downloads through the 3-slot semaphore (proves no semaphore slot leaked!).
    let drained = 0;
    while (drained < 5) {
        for (const [id, resolve] of [...resolvers.entries()]) {
            resolvers.delete(id);
            resolve(`## 章节 ${id}`);
            drained += 1;
        }
        await new Promise(resolve => setImmediate(resolve));
    }
    const text = await freshPromise;
    assert.match(text, /05-手册：章节 d5/);
});
