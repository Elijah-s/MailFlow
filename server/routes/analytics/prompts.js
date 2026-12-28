const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../../middleware/permissions');
const {
    getCustomPrompt,
    updateCustomPrompt,
} = require('../../services/analyticsPromptConfig');
const { sendLifecycleError } = require('../../services/mailAccountLifecycleService');
const {
    assertAnalyticsAccountAccess,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
const {
    ANALYSIS_REPORT_SECTION_TITLES,
    getAccountLabel,
    loadOperationalAnalyticsAccount,
} = require('./shared');

function buildAnalysisReportStructureGuide() {
    return ANALYSIS_REPORT_SECTION_TITLES
        .slice(1)
        .map(title => `## ${title}`)
        .join('\n');
}

function getAnalysisPromptContext(account) {
    const email = String(account?.email || '').toLowerCase();
    const accountLabel = getAccountLabel(email);
    const displayLabel = accountLabel && accountLabel !== 'Unknown' ? accountLabel : '当前业务线';

    return {
        accountLabel,
        productName: displayLabel,
        productAlias: displayLabel,
        description: `${displayLabel} 业务线的用户反馈分析。请严格依据本周期邮件内容归纳产品功能与用户诉求，不要臆造未在邮件中出现的产品信息。`,
        features: ['（按实际来信内容归纳，可在自定义提示词中补充具体产品背景）'],
    };
}

function getDefaultAnalysisPrompt(account = null) {
    const context = getAnalysisPromptContext(account);
    const featuresText = context.features.map(feature => `- ${feature}`).join('\n');
    const reportStructure = buildAnalysisReportStructureGuide();

    return `你是一个专业的产品问题分析师。请根据以下用户反馈邮件数据，生成详细的周度问题分析报告。

【重要说明】
这是 **${context.productAlias}** 的用户反馈分析。${context.description}
请确保分析内容严格针对当前业务线，不要混淆为其他项目。
同一统计周期内，如果同一个发件人在同一个问题类型下多次来信，必须识别为“同一用户对同一问题的重复跟进”，不要误判为多个独立用户。

【产品背景】
${context.productName} 主要功能：
${featuresText}

【周度数据概览】
- 业务: \${accountLabel}
- 统计周期: \${periodLabel}
- 本周邮件总量: \${currentTotal}封
- 上周邮件总量: \${previousTotal}封
- 环比变化: \${changeRateStr}

【问题类型统计】
\${categoryStatsSummary}

【用户邮件详细内容】
以下是各类型问题的邮件样本，包括主题和内容摘要：
\${emailContentText}

---

请严格使用以下 Markdown 顶级结构输出，不要新增、删除或重命名顶级章节：

${reportStructure}

各章节要求：

第 1 节“数据总览”和报告标题由系统自动生成，你不要写，直接从 \`## 2. 重点变化\` 开始。

2. **重点变化**
   - 提炼本期最值得关注的上升/下降问题
   - 当重复来信占比较高时，说明增长中有多少来自同一用户重复跟进

3. **问题类型拆解**（重点）
   - 对每个主要问题类型进行细分（根据邮件内容归纳子类型）
   - 统计每个子类型的大概数量，并同时区分“邮件量”和“去重用户量”
   - 识别具体的用户痛点、诉求和可能根因

4. **需要产品/运营关注的问题**
   - 列出用户集中反映、需要产品或运营知道的问题：涉及多少封邮件、多少位用户、典型说法（概括即可，不写用户个人信息）
   - 只描述现象和规模，不替产品或运营设计具体方案

5. **客服侧建议**
   - 本周客服需要优先处理的问题（例如多次来信仍未解决的用户）
   - 处理流程上的注意点；需要补充到知识库或客服手册的内容
   - 需要找产品或运营确认口径的问题清单
   - 不写具体的政策、时效、价格或补偿承诺，回复口径以手册为准

注意：地区分析仅在发现某地区问题量异常集中时才需提及，否则不必分析地区分布。
注意：当重复来信占比较高时，必须明确指出“总量增长中有多少来自同一用户重复跟进”，避免把重复跟进误写成新问题暴增。

输出格式为 Markdown，平实客观、短句、多用列表，使用数字序号和要点符号。

【排版要求】
适当使用以下 HTML 标签突出重点（请勿过度使用）：
- 严重问题/负面趋势：<span class="highlight-critical">内容</span>
- 显著改善/正面趋势：<span class="highlight-positive">内容</span>
- 关键数字/核心结论：<span class="highlight-key">内容</span>`;
}

/**
 * GET /api/analytics/custom-prompt
 * 获取账户的自定义提示词
 */
router.get('/custom-prompt', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { accountId } = req.query;
        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });
        const customPrompt = getCustomPrompt(accountId);

        res.json({
            prompt: customPrompt,
            isDefault: !customPrompt
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Get custom prompt error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '获取自定义提示词失败' });
    }
});

/**
 * POST /api/analytics/custom-prompt
 * 保存账户的自定义提示词
 */
router.post('/custom-prompt', authMiddleware, requirePermission(PERMISSIONS.RUNTIME_CONFIG_MANAGE), async (req, res) => {
    try {
        const { accountId, prompt } = req.body;
        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });
        await require('../../services/sharedState').locked('config',()=>updateCustomPrompt(accountId,prompt));

        res.json({
            success: true,
            isDefault: !prompt || !prompt.trim()
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Save custom prompt error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '保存自定义提示词失败' });
    }
});

/**
 * GET /api/analytics/default-prompt
 * 获取系统默认提示词模板
 */
router.get('/default-prompt', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const account = req.query.accountId
            ? await loadOperationalAnalyticsAccount(req.query.accountId)
            : null;
        if (account) {
            await assertAnalyticsAccountAccess(req.user, account.id, { account });
        }
        const defaultPrompt = getDefaultAnalysisPrompt(account);
        res.json({ prompt: defaultPrompt });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Get default prompt error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '获取默认提示词失败' });
    }
});

module.exports = router;
module.exports.getAnalysisPromptContext = getAnalysisPromptContext;
module.exports.getDefaultAnalysisPrompt = getDefaultAnalysisPrompt;
