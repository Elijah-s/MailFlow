const express = require('express');
const { Op } = require('sequelize');
const { authMiddleware } = require('../middleware/auth');
const { hasPermission, requirePermission, requireSuperAdmin, PERMISSIONS } = require('../middleware/permissions');
const {
    sequelize,
    AutoReplyApprovalTask,
    AutoReplyFeedback,
    AutoReplyKnowledgeCandidate,
    AutoReplyKnowledgeVersion,
    AutoReplyRun,
    AutomationRule,
    AutomationRuleVersion,
    DraftReply,
    Email,
    MailAccount,
    ReplyTemplate,
    ReplyTemplateVersion,
} = require('../models');
const v3Config = require('../services/autoReplyV3/config');
const persistence = require('../services/autoReplyV3/persistence');
const approvalService = require('../services/autoReplyV3/approvalService');
const publishWorkflow = require('../services/autoReplyV3/publishWorkflow');
const candidateWorkflow = require('../services/autoReplyV3/candidateWorkflow');

const router = express.Router();
const viewPermission = requirePermission(PERMISSIONS.AUTO_REPLY_VIEW);
const managePermission = requirePermission(PERMISSIONS.AUTO_REPLY_MANAGE);
const reviewPermission = requirePermission(PERMISSIONS.DRAFT_REPLY_REVIEW);
const publishPermission = requirePermission(PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH);
const ACTIVE_APPROVAL_STATUSES = ['pending', 'sending', 'error'];

function requirePublishAcknowledgement(req, res, next) {
    if (req.body?.acknowledgedBehaviorChange !== true) {
        return res.status(400).json({
            error: '发布会影响后续 AI 判断或回复建议，请确认后再发布',
            code: 'PUBLISH_ACK_REQUIRED',
        });
    }
    return next();
}

function parseLimit(value, fallback = 50, max = 200) {
    return Math.min(Math.max(Number.parseInt(value, 10) || fallback, 1), max);
}

function parseId(value, label = 'ID') {
    const id = Number(value);
    if (!Number.isInteger(id)) {
        const error = new Error(`无效的 ${label}`);
        error.status = 400;
        throw error;
    }
    return id;
}

function toPlain(record) {
    if (!record) return null;
    if (typeof record.toJSON === 'function') return record.toJSON();
    if (typeof record.get === 'function') return record.get({ plain: true });
    return record;
}

function serializeVersion(record) {
    return toPlain(record);
}

function serializeVersionedParent(record) {
    const item = toPlain(record);
    if (!item) return item;
    const versions = Array.isArray(item.versions) ? item.versions : [];
    const currentVersion = versions.find(version => Number(version.id) === Number(item.currentVersionId)) || null;
    return {
        ...item,
        currentVersion,
    };
}

function canViewTechnicalDetails(req) {
    return req.user?.role === 'superadmin';
}

const reasonCodeLabels = {
    high_risk_requires_review: '高风险内容，需要人工确认',
    no_published_rule_matched: '没有匹配到已发布回复策略',
    published_knowledge_matched: '命中已发布业务资料',
    knowledge_requires_manual_edit: '业务资料仅作参考，发送前必须人工编辑',
    published_rule_matched: '已命中已发布回复策略',
    published_template_missing: '策略引用的话术未发布或已缺失',
    classification_not_accepted: 'AI 分类结果不可直接采用',
    rule_requires_approval: '命中策略要求人工确认',
    unsupported_rule_action: '策略动作暂不支持',
    active_approval_exists: '已存在待确认回复任务，避免重复生成',
    classifier_not_configured: 'AI 分类服务未配置，需要人工处理',
    classifier_provider_not_found: 'AI 服务商配置不存在',
    classifier_provider_disabled: 'AI 服务商已停用',
    classifier_api_key_unavailable: 'AI 服务商密钥不可用',
    classifier_model_not_configured: 'AI 分类模型未配置',
    classifier_base_url_not_configured: 'AI 服务商地址未配置',
    classifier_unsafe_provider_url: 'AI 服务商地址未通过安全校验',
    classifier_http_error: 'AI 分类请求失败',
    classifier_invalid_json: 'AI 分类返回格式异常',
    classifier_request_failed: 'AI 分类调用异常',
    missing_category: 'AI 未给出问题类型',
    unknown_category: 'AI 给出的问题类型不在当前分类列表中',
    missing_or_unknown_handling_status: 'AI 未给出有效处理状态',
    refund_scenario_refund_request: '识别为普通退款/申请取消续订并退款',
    refund_scenario_downgrade_refund: '识别为年订阅降级为月订阅并退款',
    refund_scenario_effect_unsatisfied_refund: '识别为效果不满意要求退款',
    refund_scenario_technical_refund: '识别为技术/功能问题要求退款',
    refund_scenario_dispute_rejected_refund: '识别为争议退款驳回后再次退款',
    refund_scenario_billing_cancel_refund: '识别为取消续订并退款',
    refund_detected: 'AI 判断邮件涉及退款诉求',
    refund_first_no_dispute: '首次退款且未发现争议退款记录',
    refund_workflow_not_applicable: '未命中退款专用流程，继续走通用策略',
    dispute_state_pending: '争议查询未完成',
    dispute_state_error: '争议查询失败',
    dispute_state_missing: '缺少可靠争议查询结果',
    dispute_state_has_dispute: '已存在争议退款记录',
    dispute_state_no_dispute: '未发现争议退款记录',
    dispute_query_pending: '争议查询仍在等待中',
    dispute_query_missing: '超时后仍没有争议查询记录',
    dispute_query_error: '最新争议查询记录为失败',
    dispute_query_has_dispute: '最新争议查询确认存在争议退款',
    dispute_query_no_dispute: '最新争议查询未发现争议退款',
    dispute_query_malformed_log: '争议查询记录格式异常',
    dispute_query_not_finished: '等待争议查询完成',
    dispute_query_not_reliable: '争议查询结果不可靠',
    existing_dispute_requires_operations_review: '已有争议退款，需运营处理',
    bank_dispute_threat_detected: '用户提到银行退款/争议威胁，需运营确认',
    repeated_refund_contact_requires_support_review: '多次退款来信，需支持组确认',
    initial_no_dispute_refund_template_allowed: '首次退款且无争议，可生成待确认回复',
    unknown_dispute_state: '争议查询状态未知，需要人工确认',
    auto_send_not_allowed_in_phase_c: '当前阶段不允许自动发送',
    auto_send_policy_disabled: '自动发送策略未启用',
    auto_send_requires_low_risk: '自动发送仅允许低风险邮件',
    auto_send_forbidden_scenario: '当前场景禁止自动发送',
    auto_send_requires_no_approvals: '仍需人工确认，不能自动发送',
    auto_send_requires_published_template: '自动发送需要已发布话术',
    auto_send_requires_published_rule: '自动发送需要已发布策略',
    auto_send_scenario_not_whitelisted: '当前场景不在自动发送白名单',
    auto_send_sample_size_too_small: '样本量不足，不能自动发送',
    auto_send_rejection_rate_too_high: '历史拒绝率过高，不能自动发送',
    auto_send_edit_rate_too_high: '历史人工修改率过高，不能自动发送',
    auto_send_precision_too_low: '历史准确率不足，不能自动发送',
    auto_send_whitelist_candidate: '满足自动发送候选条件，但本期仍只进入人工确认',
};

function reasonLabels(codes = []) {
    return [...new Set(codes)]
        .filter(code => typeof code === 'string' && code.trim())
        .map(code => reasonCodeLabels[code] || '其他原因，需要人工确认');
}

function approvalReasonCodes(task = {}) {
    const metadataReasons = Array.isArray(task.metadata?.reasonCodes) ? task.metadata.reasonCodes : [];
    const payloadReasons = Array.isArray(task.decisionPayload?.reasonCodes) ? task.decisionPayload.reasonCodes : [];
    return [...metadataReasons, ...payloadReasons].filter(item => typeof item === 'string');
}

function sanitizeDraftReply(draftReply) {
    if (!draftReply) return null;
    const draft = toPlain(draftReply);
    const {
        error,
        metadata,
        zhReview,
        aiResponseRaw,
        providerId,
        model,
        knowledgeVersion,
        knowledgeSnapshotHash,
        ...safeDraft
    } = draft;
    return {
        ...safeDraft,
        reviewReference: metadata?.requiresEditBeforeSend === true
            ? '该回复命中已发布业务资料。请到“资料确认”页按业务线和问题类型查看对应内容后，再人工改写为正式回复。不要直接发送资料原文或后台处理步骤。'
            : null,
    };
}

async function loadAllowedOperatorProducts() {
    const rows = await MailAccount.findAll({
        attributes: ['externalCode'],
        raw: true,
    });
    return new Set(
        rows
            .map(row => normalizeOperatorText(row.externalCode).toUpperCase())
            .filter(Boolean),
    );
}

function sanitizeClassification(classification) {
    if (!classification) return null;
    const data = toPlain(classification);
    return {
        scenario: data.scenario || null,
        riskLevel: data.riskLevel || null,
        categorySuggestion: data.categorySuggestion || null,
        handlingStatusSuggestion: data.handlingStatusSuggestion || null,
    };
}

function sanitizeApprovalEmail(email) {
    if (!email) return null;
    const data = toPlain(email);
    const { MailAccount, account, Account, ...safe } = data;
    return safe;
}

function sanitizeApprovalAccount(account) {
    if (!account) return null;
    const data = toPlain(account);
    return {
        id: data.id ?? null,
        email: data.email || null,
    };
}

function serializeApprovalTaskForView(task, includeTechnical = false) {
    const data = approvalService.serializeTask(task);
    if (!data || includeTechnical) return data;
    const {
        decisionPayload,
        ruleVersionId,
        templateVersionId,
        knowledgeVersionId,
        metadata,
        templateVersion,
        knowledgeVersion,
        ...safe
    } = data;
    return {
        ...safe,
        email: sanitizeApprovalEmail(data.email),
        account: sanitizeApprovalAccount(data.account),
        draftReply: sanitizeDraftReply(data.draftReply),
        classification: sanitizeClassification(decisionPayload?.classification),
        reasonLabels: reasonLabels(approvalReasonCodes(data)),
        hasLastError: Boolean(metadata?.lastError || data.draftReply?.error),
        requiresEditBeforeSend: Boolean(metadata?.requiresEditBeforeSend || data.draftReply?.metadata?.requiresEditBeforeSend),
    };
}

function sanitizeTemplateVersion(version) {
    if (!version) return null;
    const { id, templateId, variables, metadata, ...safe } = toPlain(version);
    return safe;
}

function safeStringArray(value) {
    return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()) : [];
}

function buildTemplateOperatorSummary(item) {
    const metadata = item?.metadata || {};
    return {
        categoryNames: safeStringArray(metadata.categoryNames),
        round: typeof metadata.round === 'string' ? metadata.round : null,
        usageNotes: typeof metadata.usageNotes === 'string' ? metadata.usageNotes : null,
    };
}

const operatorScenarioLabels = {
    refund_request: '普通退款/取消续订并退款',
    downgrade_refund: '年订阅降级为月订阅并退款',
    effect_unsatisfied_refund: '效果不满意要求退款',
    technical_refund: '技术/功能问题要求退款',
    dispute_rejected_refund: '争议退款驳回后再次退款',
    billing_cancel_refund: '取消续订并退款',
    product_question: '产品咨询',
    account_issue: '账户问题',
    general: '其他',
};

const operatorRiskLabels = {
    low: '低风险',
    medium: '中风险',
    high: '高风险',
};

const operatorStatusLabels = {
    draft: '草稿待确认',
    approved: '已确认待发布',
    published: '已发布生效',
    retired: '已下线',
};

function normalizeOperatorText(value) {
    return String(value || '').trim();
}

function uniqueStringArray(value) {
    return [...new Set(safeStringArray(value))];
}

function operatorScenarioLabel(value) {
    const normalized = normalizeOperatorText(value);
    return operatorScenarioLabels[normalized] || normalized || '未设置';
}

function operatorRiskLabel(value) {
    const normalized = normalizeOperatorText(value).toLowerCase();
    return operatorRiskLabels[normalized] || normalized || '中风险';
}

function operatorStatusLabel(value) {
    const normalized = normalizeOperatorText(value).toLowerCase();
    return operatorStatusLabels[normalized] || normalized || '未知状态';
}

function operatorReviewStage(status) {
    const normalized = normalizeOperatorText(status).toLowerCase();
    if (normalized === 'published') return '已发布生效';
    if (normalized === 'approved') return '已确认待发布';
    return '草稿待确认';
}

function operatorMaterialRef(kind, id) {
    return Buffer.from(`${kind}:${id}`, 'utf8').toString('base64url');
}

function parseOperatorMaterialRef(value) {
    let decoded = '';
    try {
        decoded = Buffer.from(normalizeOperatorText(value), 'base64url').toString('utf8');
    } catch (error) {
        decoded = '';
    }
    const [kind, rawId] = decoded.split(':');
    if (!['template', 'rule', 'knowledge'].includes(kind) || !rawId) {
        const error = new Error('资料引用无效，请刷新后重试');
        error.status = 400;
        throw error;
    }
    return { kind, id: parseId(rawId, '资料 ID') };
}

function operatorMaterialTypeLabel(kind) {
    if (kind === 'template') return '回复参考';
    if (kind === 'rule') return '处理判断';
    return '业务说明';
}

function operatorStructuredSummary(kind, item = {}) {
    const parts = [
        item.scenarioLabel ? `识别场景：${item.scenarioLabel}` : '',
        item.categoryLabels?.length ? `适用问题：${item.categoryLabels.join('、')}` : '',
        item.riskLabel ? `处理敏感度：${item.riskLabel}` : '',
    ].filter(Boolean);
    if (kind === 'template') parts.unshift('系统整理为可参考回复内容');
    if (kind === 'rule') parts.unshift('系统整理为处理判断依据');
    if (kind === 'knowledge') parts.unshift('系统整理为业务说明资料');
    return parts.join('；');
}

function formatOperatorCategoryLabel(name, categoriesByName = new Map()) {
    const category = categoriesByName.get(name);
    return category?.displayName || name;
}

function latestVersion(versions = []) {
    return [...versions].sort((left, right) => Number(right.version || 0) - Number(left.version || 0))[0] || null;
}

function currentOrLatestVersion(item = {}) {
    return item.currentVersion || latestVersion(item.versions || []) || null;
}

function latestNonCurrentVersion(item = {}) {
    const versions = Array.isArray(item.versions) ? item.versions : [];
    const currentId = item.currentVersionId === undefined || item.currentVersionId === null ? null : Number(item.currentVersionId);
    return latestVersion(versions.filter(version => Number(version.id) !== currentId));
}

function operatorMaterialStatus(parentStatus, version) {
    return version?.status || parentStatus || 'draft';
}

function operatorBodyPreview(...values) {
    const text = values.map(value => normalizeOperatorText(value)).find(Boolean) || '';
    if (text.length <= 220) return text;
    return `${text.slice(0, 220)}...`;
}

function operatorBodyDetail(...values) {
    return values.map(value => normalizeOperatorText(value)).find(Boolean) || '';
}

function operatorPublishWarning(kind, riskLevel) {
    if (kind === 'template') return '发布后，该回复话术可被已发布策略引用并生成待确认回复。不会自动发送。';
    if (kind === 'rule') return '发布后，AI 会按该处理规则命中后续来信。不会自动发送。';
    if (normalizeOperatorText(riskLevel).toLowerCase() === 'high') return '高风险业务说明发布后只作为人工确认参考，不应配置自动发送。';
    return '发布后，该业务说明会进入 AI 可引用资料库。不会自动发送。';
}

function serializeOperatorTemplate(record, categoriesByName = new Map(), versionOverride = null) {
    const item = serializeVersionedParent(record);
    const version = versionOverride || currentOrLatestVersion(item);
    const summary = buildTemplateOperatorSummary(item);
    const categoryNames = uniqueStringArray(summary.categoryNames);
    const status = operatorMaterialStatus(item.status, version);
    const result = {
        id: item.id,
        ref: operatorMaterialRef('template', item.id),
        viewRef: `template:${item.id}:${version?.id || 'none'}`,
        materialTypeLabel: operatorMaterialTypeLabel('template'),
        title: item.name,
        businessLine: item.product || '通用',
        scenarioLabel: operatorScenarioLabel(item.scenario),
        riskLabel: operatorRiskLabel(item.riskLevel),
        status,
        statusLabel: operatorStatusLabel(status),
        reviewStage: operatorReviewStage(status),
        bodyPreview: operatorBodyPreview(version?.bodyZh, version?.body),
        bodyDetail: operatorBodyDetail(version?.bodyZh, version?.body),
        usageNotes: summary.usageNotes || '',
        categoryLabels: categoryNames.map(name => formatOperatorCategoryLabel(name, categoriesByName)),
        canApprove: version?.status === 'draft',
        canPublish: version?.status === 'approved',
        publishWarning: operatorPublishWarning('template', item.riskLevel),
        updatedAt: item.updatedAt || version?.updatedAt || null,
    };
    result.structuredSummary = operatorStructuredSummary('template', result);
    return result;
}

function describeOperatorRule(version) {
    if (!version) return '';
    const action = normalizeOperatorText(version.actions?.action || version.actions?.decision);
    const approvals = Array.isArray(version.actions?.requiredApprovals) ? version.actions.requiredApprovals : [];
    if (action === 'draft') return '命中后生成待确认回复';
    if (approvals.includes('operations_review')) return '命中后需要运营确认';
    if (approvals.includes('support_review')) return '命中后需要支持组确认';
    return '命中后需要人工确认';
}

function conditionNames(condition) {
    if (!condition) return [];
    if (Array.isArray(condition)) return uniqueStringArray(condition);
    if (Array.isArray(condition.names)) return uniqueStringArray(condition.names);
    if (Array.isArray(condition.values)) return uniqueStringArray(condition.values);
    if (condition.equals) return [String(condition.equals)];
    return [];
}

function serializeOperatorRule(record, categoriesByName = new Map(), versionOverride = null) {
    const item = serializeVersionedParent(record);
    const version = versionOverride || currentOrLatestVersion(item);
    const categoryNames = conditionNames(version?.categoryCondition);
    const status = operatorMaterialStatus(item.status, version);
    const result = {
        id: item.id,
        ref: operatorMaterialRef('rule', item.id),
        viewRef: `rule:${item.id}:${version?.id || 'none'}`,
        materialTypeLabel: operatorMaterialTypeLabel('rule'),
        title: item.name,
        businessLine: item.product || '通用',
        scenarioLabel: operatorScenarioLabel(item.scenario || version?.conditions?.scenario?.equals),
        riskLabel: operatorRiskLabel(item.riskLevel || version?.conditions?.riskLevel?.equals),
        status,
        statusLabel: operatorStatusLabel(status),
        reviewStage: operatorReviewStage(status),
        bodyPreview: describeOperatorRule(version),
        bodyDetail: item.metadata?.usageNotes || describeOperatorRule(version),
        usageNotes: item.metadata?.usageNotes || '',
        categoryLabels: categoryNames.map(name => formatOperatorCategoryLabel(name, categoriesByName)),
        canApprove: version?.status === 'draft',
        canPublish: version?.status === 'approved',
        publishWarning: operatorPublishWarning('rule', item.riskLevel),
        updatedAt: item.updatedAt || version?.updatedAt || null,
    };
    result.structuredSummary = operatorStructuredSummary('rule', result);
    return result;
}

function serializeOperatorKnowledge(record, categoriesByName = new Map()) {
    const item = toPlain(record);
    const categoryNames = conditionNames(item.categoryCondition);
    const status = item.status || 'draft';
    const result = {
        id: item.id,
        ref: operatorMaterialRef('knowledge', item.id),
        viewRef: `knowledge:${item.id}`,
        materialTypeLabel: operatorMaterialTypeLabel('knowledge'),
        title: item.title,
        businessLine: item.product || '通用',
        scenarioLabel: operatorScenarioLabel(item.scenario),
        riskLabel: operatorRiskLabel(item.riskLevel),
        status,
        statusLabel: operatorStatusLabel(status),
        reviewStage: operatorReviewStage(status),
        bodyPreview: operatorBodyPreview(item.contentZh, item.content),
        bodyDetail: operatorBodyDetail(item.contentZh, item.content),
        usageNotes: item.metadata?.usageNotes || item.metadata?.reviewReason || '',
        categoryLabels: categoryNames.map(name => formatOperatorCategoryLabel(name, categoriesByName)),
        canApprove: item.status === 'draft',
        canPublish: item.status === 'approved',
        publishWarning: operatorPublishWarning('knowledge', item.riskLevel),
        updatedAt: item.updatedAt || null,
    };
    result.structuredSummary = operatorStructuredSummary('knowledge', result);
    return result;
}

function operatorVersionListItems(record, categoriesByName, serializer) {
    const item = serializeVersionedParent(record);
    if (!item) return [];
    const items = [];
    if (item.currentVersion) {
        items.push(serializer(record, categoriesByName, item.currentVersion));
    }
    const latestPending = latestNonCurrentVersion(item);
    if (latestPending && latestPending.status !== 'published') {
        items.push(serializer(record, categoriesByName, latestPending));
    }
    if (items.length === 0) {
        const fallback = latestVersion(item.versions || []);
        if (fallback) items.push(serializer(record, categoriesByName, fallback));
    }
    return items;
}

async function loadCategoriesByName() {
    const { EmailCategory } = require('../models');
    const rows = await EmailCategory.findAll({ attributes: ['name', 'displayName'], raw: true });
    return new Map(rows.map(row => [row.name, row]));
}

function inferOperatorScenario(text) {
    const source = normalizeOperatorText(text).toLowerCase();
    if (/争议退款.*驳回|dispute.*rejected|rejected.*dispute|chargeback.*rejected|驳回.*退款/.test(source)) return 'dispute_rejected_refund';
    if (/年订阅|annual|yearly|降级|downgrade|退差价|refund.*difference/.test(source)) return 'downgrade_refund';
    if (/效果不满意|不满意|生成效果|效果差|not satisfied|unsatisfied|poor result|bad result|quality.*refund/.test(source)) return 'effect_unsatisfied_refund';
    if (/技术问题.*退款|功能问题.*退款|bug.*refund|technical.*refund|failed.*refund|失败.*退款|error.*refund/.test(source)) return 'technical_refund';
    if (/取消续订.*退款|cancel.*renewal.*refund|cancel.*subscription.*refund|续订.*退款/.test(source)) return 'billing_cancel_refund';
    if (/争议退款|chargeback|dispute.*refund|bank refund|联系银行|银行退款|退款|refund|退费|退钱/.test(source)) return 'refund_request';
    if (/版权|商用|commercial|copyright|license|授权/.test(source)) return 'policy_licensing_request_license';
    if (/隐私|gdpr|删除数据|delete.*data|data deletion|privacy/.test(source)) return 'policy_privacy_data_rights';
    if (/封号|违规|prohibited|suspend|blocked|内容安全/.test(source)) return 'policy_prohibited_content_enforcement';
    if (/额度|quota|credit|订阅|subscription|续订|cancel/.test(source)) return 'billing_account_subscription_transfer';
    if (/上传|文件|附件|音频|audio|技术|bug|失败|error|failed/.test(source)) return 'technical_upload_processing_issue';
    if (/价格|套餐|plan|pricing|basic|standard|professional/.test(source)) return 'billing_pricing_plans';
    if (/登录|注册|账号|account|login|sign in|delete account/.test(source)) return 'account_registration_login_deletion';
    return 'general';
}

function inferOperatorRisk(text, scenario) {
    const source = normalizeOperatorText(text).toLowerCase();
    if ([
        'refund_request',
        'dispute_rejected_refund',
        'downgrade_refund',
        'effect_unsatisfied_refund',
        'technical_refund',
        'billing_cancel_refund',
    ].includes(String(scenario || ''))) return 'high';
    if (/退款|refund|chargeback|dispute|联系银行|银行退款|版权|copyright|商用|legal|gdpr|隐私|删除数据|封号|违规|suspend/.test(source)) return 'high';
    if (/额度|quota|credit|账号|account|订阅|subscription|上传|voice|bug|失败|error|failed/.test(source)) return 'medium';
    if (String(scenario || '').startsWith('policy_')) return 'high';
    return 'low';
}

function inferOperatorCategories(text, scenario) {
    const source = normalizeOperatorText(text).toLowerCase();
    if ([
        'refund_request',
        'dispute_rejected_refund',
        'downgrade_refund',
        'effect_unsatisfied_refund',
        'technical_refund',
        'billing_cancel_refund',
    ].includes(String(scenario || ''))) return ['account_refund'];
    if (/退款|refund|chargeback|dispute|银行/.test(source)) return ['account_refund'];
    if (/版权|商用|copyright|license|授权/.test(source)) return ['licensing_request'];
    if (/额度|quota|credit/.test(source)) return ['account_transfer'];
    if (/订阅|subscription|套餐|plan|pricing|价格/.test(source)) return ['account_subscription'];
    if (/登录|注册|账号|account|login/.test(source)) return ['account_query'];
    if (/上传|voice|audio|bug|失败|error|failed|技术/.test(source)) return ['usage_bug_report', 'usage_feature_request'];
    if (/参数|标签|tag|style|风格/.test(source)) return ['usage_configuration_help'];
    if (/功能|feature|使用|how to|教程/.test(source)) return ['usage_feature_request', 'usage_general_help'];
    if (scenario === 'policy_prohibited_content_enforcement') return ['account_abnormal'];
    return ['usage_general_help'];
}

function inferOperatorTitle(content, fallback = 'AI 回复资料变更') {
    const titleLine = normalizeOperatorText(content)
        .split(/\r?\n/)
        .map(line => line.replace(/^#+\s*/, '').trim())
        .find(Boolean);
    if (!titleLine) return fallback;
    return titleLine.length > 80 ? `${titleLine.slice(0, 80)}...` : titleLine;
}

async function createOperatorSubmission(input, actorId) {
    const content = normalizeOperatorText(input.content);
    if (!content) {
        const error = new Error('请粘贴需要更新的资料内容');
        error.status = 400;
        throw error;
    }
    const product = normalizeOperatorText(input.product).toUpperCase();
    if (!product) {
        const error = new Error('请选择这条资料适用的业务线');
        error.status = 400;
        throw error;
    }
    const allowedProducts = await loadAllowedOperatorProducts();
    if (!allowedProducts.has(product)) {
        const error = new Error('所选业务线不存在，请从当前邮箱业务线列表中重新选择');
        error.status = 400;
        throw error;
    }

    const scenario = inferOperatorScenario(content);
    const riskLevel = inferOperatorRisk(content, scenario);
    const categoryNames = inferOperatorCategories(content, scenario);
    const title = normalizeOperatorText(input.title) || inferOperatorTitle(content);
    const sourceNote = normalizeOperatorText(input.sourceNote);
    const structuredContent = [
        `客服处理要求：${content}`,
        sourceNote ? `来源说明：${sourceNote}` : '',
    ].filter(Boolean).join('\n\n');

    const version = await AutoReplyKnowledgeVersion.create({
        version: `operator-submission-${Date.now()}`,
        product,
        sourceType: 'operator_submission',
        title,
        content: structuredContent,
        contentZh: content,
        categoryCondition: { names: categoryNames },
        scenario,
        riskLevel,
        status: 'draft',
        sourceRefs: [],
        metadata: {
            operatorSubmitted: true,
            submittedBy: actorId || null,
            submittedAt: new Date().toISOString(),
            sourceNote: sourceNote || null,
            inferredScenario: scenario,
            inferredRiskLevel: riskLevel,
            inferredCategoryNames: categoryNames,
            originalContent: content,
        },
    });

    return {
        material: {
            id: version.id,
            ref: operatorMaterialRef('knowledge', version.id),
            materialTypeLabel: operatorMaterialTypeLabel('knowledge'),
            title: version.title,
            status: version.status,
            statusLabel: operatorStatusLabel(version.status),
            scenarioLabel: operatorScenarioLabel(scenario),
            riskLabel: operatorRiskLabel(riskLevel),
        },
    };
}

async function findLatestMaterialVersion(kind, id) {
    if (kind === 'knowledge') {
        const version = await AutoReplyKnowledgeVersion.findByPk(parseId(id));
        return { parent: null, version };
    }

    if (kind === 'template') {
        const parent = await ReplyTemplate.findByPk(parseId(id), {
            include: [{ model: ReplyTemplateVersion, as: 'versions' }],
        });
        if (!parent) return { parent: null, version: null };
        return { parent, version: latestVersion(parent.versions || []) };
    }

    const parent = await AutomationRule.findByPk(parseId(id), {
        include: [{ model: AutomationRuleVersion, as: 'versions' }],
    });
    if (!parent) return { parent: null, version: null };
    return { parent, version: latestVersion(parent.versions || []) };
}

function serializeTemplateForView(record, includeTechnical = false) {
    const item = serializeVersionedParent(record);
    if (!item) return item;
    const withSummary = {
        ...item,
        operatorSummary: buildTemplateOperatorSummary(item),
    };
    if (includeTechnical) return withSummary;
    const { key, currentVersionId, metadata, versions, currentVersion, ...safe } = item;
    return {
        ...safe,
        operatorSummary: buildTemplateOperatorSummary(item),
        currentVersion: sanitizeTemplateVersion(currentVersion),
        versions: [],
    };
}

function sanitizeRuleVersion(version) {
    if (!version) return null;
    const {
        id,
        ruleId,
        categoryCondition,
        handlingStatusCondition,
        conditions,
        actions,
        metadata,
        ...safe
    } = toPlain(version);
    return safe;
}

function serializeRuleForView(record, includeTechnical = false) {
    const item = serializeVersionedParent(record);
    if (!item || includeTechnical) return item;
    const { key, currentVersionId, metadata, versions, currentVersion, ...safe } = item;
    return {
        ...safe,
        currentVersion: sanitizeRuleVersion(currentVersion),
        versions: [],
    };
}

function serializeKnowledgeForView(record, includeTechnical = false) {
    const item = toPlain(record);
    if (!item || includeTechnical) return item;
    const { version, sourceType, sourceRefs, metadata, ...safe } = item;
    return safe;
}

function serializeCandidateForView(record, includeTechnical = false) {
    const item = toPlain(record);
    if (!item || includeTechnical) return item;
    const { sourceType, sourceEmailIds, publishedRef, metadata, ...safe } = item;
    return {
        ...safe,
        hasSourceEmails: Array.isArray(sourceEmailIds) && sourceEmailIds.length > 0,
    };
}

function serializeRunForView(record, includeTechnical = false) {
    const item = toPlain(record);
    if (!item || includeTechnical) return item;
    const {
        riskReasons,
        knowledgeRefs,
        evidence,
        verificationResult,
        zhReview,
        error,
        metadata,
        ...safe
    } = item;
    return {
        ...safe,
        reasonLabels: reasonLabels([
            ...(Array.isArray(riskReasons) ? riskReasons : []),
            ...(Array.isArray(metadata?.reasonCodes) ? metadata.reasonCodes : []),
        ]),
        hasError: Boolean(error),
    };
}

function serializeFeedbackForView(record, includeTechnical = false) {
    const item = toPlain(record);
    if (!item || includeTechnical) return item;
    const {
        draftReplyId,
        runId,
        actorId,
        originalBody,
        finalBody,
        editSummary,
        templateVersionId,
        ruleVersionId,
        knowledgeVersionId,
        metadata,
        ...safe
    } = item;
    return {
        ...safe,
        hasOriginalBody: Boolean(originalBody),
        hasFinalBody: Boolean(finalBody),
        hasEditSummary: Boolean(editSummary),
        reasonLabels: reasonLabels(Array.isArray(metadata?.reasonCodes) ? metadata.reasonCodes : []),
    };
}

function routeError(next, res, error) {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code || null });
    return next(error);
}

router.get('/auto-reply/v3/status', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const [
            pendingApprovals,
            pendingDrafts,
            candidates,
            publishedTemplates,
            publishedRules,
            publishedKnowledge,
            latestPublishedKnowledge,
            latestKnowledge,
            todayRuns,
        ] = await Promise.all([
            AutoReplyApprovalTask.count({ where: { status: { [Op.in]: ACTIVE_APPROVAL_STATUSES } } }),
            DraftReply.count({ where: { status: 'pending', triggerType: 'auto_reply_v3' } }),
            AutoReplyKnowledgeCandidate.count({ where: { status: 'candidate' } }),
            ReplyTemplate.count({ where: { status: 'published' } }),
            AutomationRule.count({ where: { status: 'published' } }),
            AutoReplyKnowledgeVersion.count({ where: { status: 'published' } }),
            AutoReplyKnowledgeVersion.findOne({
                where: { status: 'published' },
                order: [['publishedAt', 'DESC'], ['updatedAt', 'DESC'], ['id', 'DESC']],
            }),
            AutoReplyKnowledgeVersion.findOne({
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            }),
            AutoReplyRun.findAll({
                where: { createdAt: { [Op.gte]: startOfToday } },
                attributes: ['decision', 'metadata'],
                raw: true,
            }),
        ]);
        const v3TodayRuns = todayRuns.filter(run => run.metadata?.autoReplyVersion === 'v3');
        const metrics = {
            pendingApprovals,
            pendingDrafts,
            templates: publishedTemplates,
            rules: publishedRules,
            knowledgeVersions: publishedKnowledge,
            candidates,
            runsToday: v3TodayRuns.length,
            sentToday: v3TodayRuns.filter(run => ['sent', 'auto_sent', 'approved'].includes(run.decision)).length,
            rejectedToday: v3TodayRuns.filter(run => run.decision === 'rejected').length,
            failedToday: v3TodayRuns.filter(run => ['failed', 'error'].includes(run.decision)).length,
        };
        const includeTechnical = canViewTechnicalDetails(req);
        const payload = {
            enabled: v3Config.isV3Enabled(),
            draftOnly: v3Config.isV3DraftOnly(),
            killSwitch: v3Config.isV3Killed(),
            status: v3Config.isV3Killed() ? 'stopped' : v3Config.isV3Enabled() ? 'ready' : 'disabled',
            mode: v3Config.isV3DraftOnly() ? 'draft_only' : 'approval_send',
            currentKnowledgeVersion: latestPublishedKnowledge?.version || null,
            latestKnowledgeVersion: latestKnowledge?.version || null,
            legacy: {
                autoDraft: v3Config.isLegacyAutoDraftEnabled(),
                v2: v3Config.isLegacyV2Enabled(),
                manualRun: v3Config.isLegacyManualRunEnabled(),
            },
            counts: { pendingApprovals, pendingDrafts, candidates },
            metrics,
            permissions: {
                canView: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_VIEW),
                canManage: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_MANAGE),
                canReview: hasPermission(req.user, PERMISSIONS.DRAFT_REPLY_REVIEW),
                canPublish: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
                canUseKillSwitch: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_KILL_SWITCH),
            },
        };
        if (!includeTechnical) {
            delete payload.enabled;
            delete payload.draftOnly;
            delete payload.killSwitch;
            delete payload.currentKnowledgeVersion;
            delete payload.latestKnowledgeVersion;
            delete payload.legacy;
        }
        res.json(payload);
    } catch (error) {
        next(error);
    }
});

router.get('/auto-reply/v3/operator/dashboard', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const [pendingApprovals, draftTemplates, draftRules, draftKnowledge, candidates] = await Promise.all([
            AutoReplyApprovalTask.count({ where: { status: { [Op.in]: ACTIVE_APPROVAL_STATUSES } } }),
            ReplyTemplateVersion.count({ where: { status: 'draft' } }),
            AutomationRuleVersion.count({ where: { status: 'draft' } }),
            AutoReplyKnowledgeVersion.count({ where: { status: 'draft' } }),
            AutoReplyKnowledgeCandidate.count({ where: { status: 'candidate' } }),
        ]);

        res.json({
            primaryAction: pendingApprovals > 0 ? 'review_replies' : draftTemplates + draftRules + draftKnowledge > 0 ? 'review_materials' : 'monitor',
            metrics: {
                pendingApprovals,
                draftMaterials: draftTemplates + draftRules + draftKnowledge,
                learningCandidates: candidates,
            },
            guidance: {
                reviewReplies: '先处理 AI 待确认回复。系统不会绕过人工直接发送。',
                reviewMaterials: '草稿资料不会影响 AI 行为；发布后才会生效。',
                publish: '发布是唯一会影响后续 AI 判断或回复建议的动作。',
            },
            permissions: {
                canView: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_VIEW),
                canManage: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_MANAGE),
                canReview: hasPermission(req.user, PERMISSIONS.DRAFT_REPLY_REVIEW),
                canPublish: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
            },
        });
    } catch (error) {
        next(error);
    }
});

router.get('/auto-reply/v3/operator/materials', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const categoriesByName = await loadCategoriesByName();
        const [templates, rules, knowledgeVersions] = await Promise.all([
            ReplyTemplate.findAll({
                include: [{ model: ReplyTemplateVersion, as: 'versions' }],
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                limit: parseLimit(req.query.limit, 200),
            }),
            AutomationRule.findAll({
                include: [{ model: AutomationRuleVersion, as: 'versions' }],
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                limit: parseLimit(req.query.limit, 200),
            }),
            AutoReplyKnowledgeVersion.findAll({
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                limit: parseLimit(req.query.limit, 200),
            }),
        ]);
        const status = normalizeOperatorText(req.query.status).toLowerCase();
        const items = [
            ...templates.flatMap(item => operatorVersionListItems(item, categoriesByName, serializeOperatorTemplate)),
            ...rules.flatMap(item => operatorVersionListItems(item, categoriesByName, serializeOperatorRule)),
            ...knowledgeVersions.map(item => serializeOperatorKnowledge(item, categoriesByName)),
        ]
            .filter(item => !status || item.status === status)
            .sort((left, right) => new Date(right.updatedAt || 0).getTime() - new Date(left.updatedAt || 0).getTime());

        res.json({ items });
    } catch (error) {
        next(error);
    }
});

router.post('/auto-reply/v3/operator/submissions', authMiddleware, managePermission, async (req, res, next) => {
    try {
        const result = await createOperatorSubmission(req.body || {}, req.user?.id || null);
        res.status(201).json(result);
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/operator/materials/:ref/approve', authMiddleware, publishPermission, async (req, res, next) => {
    try {
        const { kind, id } = parseOperatorMaterialRef(req.params.ref);
        const { version } = await findLatestMaterialVersion(kind, id);
        if (!version) return res.status(404).json({ error: '资料不存在' });
        res.json({ version: serializeVersion(await publishWorkflow.approveVersion(version, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/operator/materials/:ref/publish', authMiddleware, publishPermission, requirePublishAcknowledgement, async (req, res, next) => {
    try {
        const { kind, id } = parseOperatorMaterialRef(req.params.ref);
        const { parent, version } = await findLatestMaterialVersion(kind, id);
        if (!version) return res.status(404).json({ error: '资料不存在' });
        res.json({ version: serializeVersion(await publishWorkflow.publishVersion(version, parent, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/trigger', authMiddleware, managePermission, async (req, res, next) => {
    try {
        const emailId = parseId(req.body?.emailId, '邮件 ID');
        const result = await persistence.processIncomingEmail(emailId);
        res.json({
            skipped: result.skipped === true,
            reason: result.reason || null,
            run: serializeVersion(result.run),
            draft: serializeVersion(result.draft),
            approvalTask: approvalService.serializeTask(result.approvalTask),
        });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.get('/auto-reply/v3/approval-tasks', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const where = {};
        if (req.query.statuses) {
            const statuses = String(req.query.statuses)
                .split(',')
                .map(item => item.trim())
                .filter(Boolean);
            if (statuses.length > 0) where.status = { [Op.in]: statuses };
        } else if (req.query.status) {
            where.status = String(req.query.status);
        }
        const items = await AutoReplyApprovalTask.findAll({
            where,
            include: [
                { model: Email, as: 'email', attributes: ['id', 'subject', 'from', 'fromName', 'preview', 'receivedAt', 'category', 'handlingStatus'] },
                { model: DraftReply, as: 'draftReply' },
                { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
            ],
            order: [['createdAt', 'DESC'], ['id', 'DESC']],
            limit: parseLimit(req.query.limit, 100),
        });
        res.json({ items: items.map(item => serializeApprovalTaskForView(item, false)) });
    } catch (error) {
        next(error);
    }
});

router.get('/auto-reply/v3/approval-tasks/:id', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const task = await approvalService.loadApprovalTask(req.params.id);
        res.json({ task: serializeApprovalTaskForView(task, false) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/approval-tasks/:id/approve', authMiddleware, reviewPermission, async (req, res, next) => {
    try {
        const result = await approvalService.approveTask(req.params.id, { actorId: req.user?.id || null });
        res.json({
            success: result.success === true,
            messageId: result.messageId || null,
            task: serializeApprovalTaskForView(result.task, false),
        });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/approval-tasks/:id/edit-approve', authMiddleware, reviewPermission, async (req, res, next) => {
    try {
        const result = await approvalService.approveTask(req.params.id, {
            actorId: req.user?.id || null,
            subject: req.body?.subject,
            body: req.body?.body,
            editSummary: req.body?.editSummary,
        });
        res.json({
            success: result.success === true,
            messageId: result.messageId || null,
            task: serializeApprovalTaskForView(result.task, false),
        });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/approval-tasks/:id/reject', authMiddleware, reviewPermission, async (req, res, next) => {
    try {
        const result = await approvalService.rejectTask(req.params.id, {
            actorId: req.user?.id || null,
            reason: req.body?.reason || null,
        });
        res.json({
            success: result.success === true,
            task: serializeApprovalTaskForView(result.task, false),
        });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.get('/auto-reply/v3/templates', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const items = await ReplyTemplate.findAll({
            include: [{ model: ReplyTemplateVersion, as: 'versions' }],
            order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            limit: parseLimit(req.query.limit, 100),
        });
        res.json({ items: items.map(item => serializeTemplateForView(item, canViewTechnicalDetails(req))) });
    } catch (error) {
        next(error);
    }
});

router.post('/auto-reply/v3/templates', authMiddleware, requireSuperAdmin, async (req, res, next) => {
    try {
        const key = String(req.body?.key || '').trim();
        const name = String(req.body?.name || '').trim();
        const body = String(req.body?.body || '').trim();
        if (!key || !name || !body) return res.status(400).json({ error: '模板 key、名称和正文不能为空' });

        const result = await sequelize.transaction(async transaction => {
            const template = await ReplyTemplate.create({
                accountId: req.body?.accountId || null,
                key,
                name,
                product: req.body?.product || null,
                scenario: req.body?.scenario || null,
                riskLevel: req.body?.riskLevel || 'medium',
                status: 'draft',
                createdBy: req.user?.id || null,
                metadata: req.body?.metadata || {},
            }, { transaction });
            const version = await ReplyTemplateVersion.create({
                templateId: template.id,
                version: 1,
                language: req.body?.language || 'en',
                subject: req.body?.subject || null,
                body,
                bodyZh: req.body?.bodyZh || null,
                variables: Array.isArray(req.body?.variables) ? req.body.variables : [],
                status: 'draft',
                metadata: req.body?.versionMetadata || {},
            }, { transaction });
            return { template, version };
        });
        res.status(201).json({ template: toPlain(result.template), version: toPlain(result.version) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/template-versions/:id/approve', authMiddleware, requireSuperAdmin, async (req, res, next) => {
    try {
        const version = await ReplyTemplateVersion.findByPk(parseId(req.params.id));
        if (!version) return res.status(404).json({ error: '模板版本不存在' });
        res.json({ version: serializeVersion(await publishWorkflow.approveVersion(version, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/template-versions/:id/publish', authMiddleware, requireSuperAdmin, requirePublishAcknowledgement, async (req, res, next) => {
    try {
        const version = await ReplyTemplateVersion.findByPk(parseId(req.params.id));
        if (!version) return res.status(404).json({ error: '模板版本不存在' });
        const template = await ReplyTemplate.findByPk(version.templateId);
        res.json({ version: serializeVersion(await publishWorkflow.publishVersion(version, template, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.get('/auto-reply/v3/rules', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const items = await AutomationRule.findAll({
            include: [{ model: AutomationRuleVersion, as: 'versions' }],
            order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            limit: parseLimit(req.query.limit, 100),
        });
        res.json({ items: items.map(item => serializeRuleForView(item, canViewTechnicalDetails(req))) });
    } catch (error) {
        next(error);
    }
});

router.post('/auto-reply/v3/rules', authMiddleware, requireSuperAdmin, async (req, res, next) => {
    try {
        const key = String(req.body?.key || '').trim();
        const name = String(req.body?.name || '').trim();
        if (!key || !name) return res.status(400).json({ error: '规则 key 和名称不能为空' });
        const result = await sequelize.transaction(async transaction => {
            const rule = await AutomationRule.create({
                accountId: req.body?.accountId || null,
                key,
                name,
                product: req.body?.product || null,
                scenario: req.body?.scenario || null,
                riskLevel: req.body?.riskLevel || 'medium',
                status: 'draft',
                createdBy: req.user?.id || null,
                metadata: req.body?.metadata || {},
            }, { transaction });
            const version = await AutomationRuleVersion.create({
                ruleId: rule.id,
                version: 1,
                categoryCondition: req.body?.categoryCondition || null,
                handlingStatusCondition: req.body?.handlingStatusCondition || null,
                conditions: req.body?.conditions || {},
                actions: req.body?.actions || {},
                priority: Number(req.body?.priority) || 100,
                status: 'draft',
                metadata: req.body?.versionMetadata || {},
            }, { transaction });
            return { rule, version };
        });
        res.status(201).json({ rule: toPlain(result.rule), version: toPlain(result.version) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/rule-versions/:id/approve', authMiddleware, requireSuperAdmin, async (req, res, next) => {
    try {
        const version = await AutomationRuleVersion.findByPk(parseId(req.params.id));
        if (!version) return res.status(404).json({ error: '规则版本不存在' });
        res.json({ version: serializeVersion(await publishWorkflow.approveVersion(version, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/rule-versions/:id/publish', authMiddleware, requireSuperAdmin, requirePublishAcknowledgement, async (req, res, next) => {
    try {
        const version = await AutomationRuleVersion.findByPk(parseId(req.params.id));
        if (!version) return res.status(404).json({ error: '规则版本不存在' });
        const rule = await AutomationRule.findByPk(version.ruleId);
        res.json({ version: serializeVersion(await publishWorkflow.publishVersion(version, rule, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.get('/auto-reply/v3/knowledge-versions', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const where = {};
        if (req.query.status) where.status = String(req.query.status);
        if (req.query.product) where.product = String(req.query.product);
        const items = await AutoReplyKnowledgeVersion.findAll({
            where,
            order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            limit: parseLimit(req.query.limit, 100),
        });
        res.json({ items: items.map(item => serializeKnowledgeForView(item, canViewTechnicalDetails(req))) });
    } catch (error) {
        next(error);
    }
});

router.post('/auto-reply/v3/knowledge-versions', authMiddleware, requireSuperAdmin, async (req, res, next) => {
    try {
        const title = String(req.body?.title || '').trim();
        const content = String(req.body?.content || '').trim();
        if (!title || !content) return res.status(400).json({ error: '知识标题和内容不能为空' });
        const version = await AutoReplyKnowledgeVersion.create({
            version: req.body?.version || `manual-${Date.now()}`,
            product: req.body?.product || null,
            sourceType: req.body?.sourceType || 'manual',
            title,
            content,
            contentZh: req.body?.contentZh || null,
            categoryCondition: req.body?.categoryCondition || null,
            scenario: req.body?.scenario || null,
            riskLevel: req.body?.riskLevel || 'medium',
            status: 'draft',
            effectiveFrom: req.body?.effectiveFrom || null,
            expiresAt: req.body?.expiresAt || null,
            sourceRefs: Array.isArray(req.body?.sourceRefs) ? req.body.sourceRefs : [],
            metadata: req.body?.metadata || {},
        });
        res.status(201).json({ version: toPlain(version) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/knowledge-versions/:id/approve', authMiddleware, requireSuperAdmin, async (req, res, next) => {
    try {
        const version = await AutoReplyKnowledgeVersion.findByPk(parseId(req.params.id));
        if (!version) return res.status(404).json({ error: '知识版本不存在' });
        res.json({ version: serializeVersion(await publishWorkflow.approveVersion(version, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/knowledge-versions/:id/publish', authMiddleware, requireSuperAdmin, requirePublishAcknowledgement, async (req, res, next) => {
    try {
        const version = await AutoReplyKnowledgeVersion.findByPk(parseId(req.params.id));
        if (!version) return res.status(404).json({ error: '知识版本不存在' });
        res.json({ version: serializeVersion(await publishWorkflow.publishVersion(version, null, { actorId: req.user?.id || null })) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.get('/auto-reply/v3/candidates', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const where = {};
        if (req.query.status) where.status = String(req.query.status);
        const items = await AutoReplyKnowledgeCandidate.findAll({
            where,
            order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            limit: parseLimit(req.query.limit, 100),
        });
        res.json({ items: items.map(item => serializeCandidateForView(item, canViewTechnicalDetails(req))) });
    } catch (error) {
        next(error);
    }
});

router.post('/auto-reply/v3/candidates/:id/review', authMiddleware, managePermission, async (req, res, next) => {
    try {
        const candidate = await AutoReplyKnowledgeCandidate.findByPk(parseId(req.params.id));
        if (!candidate) return res.status(404).json({ error: '学习候选不存在' });
        const reviewed = await candidateWorkflow.reviewCandidate(candidate, {
            actorId: req.user?.id || null,
            status: req.body?.status || 'reviewed',
            reviewNotes: req.body?.reviewNotes || req.body?.notes || null,
        });
        res.json({ candidate: toPlain(reviewed) });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.post('/auto-reply/v3/candidates/:id/publish-input', authMiddleware, requireSuperAdmin, async (req, res, next) => {
    try {
        const candidate = await AutoReplyKnowledgeCandidate.findByPk(parseId(req.params.id));
        if (!candidate) return res.status(404).json({ error: '学习候选不存在' });
        const input = candidate.candidateType === 'template'
            ? candidateWorkflow.buildTemplateInput(candidate, req.body || {})
            : candidateWorkflow.buildKnowledgeVersionInput(candidate, req.body || {});
        res.json({ input });
    } catch (error) {
        routeError(next, res, error);
    }
});

router.get('/auto-reply/v3/runs', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const where = {};
        if (req.query.decision) where.decision = String(req.query.decision);
        if (req.query.emailId) where.emailId = parseId(req.query.emailId, '邮件 ID');
        const items = await AutoReplyRun.findAll({
            where,
            include: [{ model: Email, as: 'email', attributes: ['id', 'subject', 'from', 'receivedAt'] }],
            order: [['createdAt', 'DESC'], ['id', 'DESC']],
            limit: parseLimit(req.query.limit, 100),
        });
        res.json({
            items: items
                .map(toPlain)
                .filter(item => item.metadata?.autoReplyVersion === 'v3')
                .map(item => serializeRunForView(item, false)),
        });
    } catch (error) {
        next(error);
    }
});

router.get('/auto-reply/v3/feedbacks', authMiddleware, viewPermission, async (req, res, next) => {
    try {
        const where = {};
        if (req.query.emailId) where.emailId = parseId(req.query.emailId, '邮件 ID');
        const items = await AutoReplyFeedback.findAll({
            where,
            order: [['createdAt', 'DESC'], ['id', 'DESC']],
            limit: parseLimit(req.query.limit, 100),
        });
        res.json({ items: items.map(item => serializeFeedbackForView(item, canViewTechnicalDetails(req))) });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
