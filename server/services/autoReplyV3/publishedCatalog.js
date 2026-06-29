const { Op } = require('sequelize');

function toPlain(record) {
    if (!record) return record;
    if (typeof record.get === 'function') return record.get({ plain: true });
    if (typeof record.toJSON === 'function') return record.toJSON();
    return record;
}

function buildParentInclude(parentModel, as, accountId) {
    if (!parentModel) return undefined;
    const include = { model: parentModel, as, required: false };
    if (accountId === undefined || accountId === null || accountId === '') return [include];

    return [{
        ...include,
        required: true,
        where: {
            [Op.or]: [
                { accountId: null },
                { accountId },
            ],
        },
    }];
}

function normalizeStatus(value) {
    return String(value || '').trim().toLowerCase();
}

function normalizeComparable(value) {
    return String(value ?? '').trim().toLowerCase();
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function getParent(record, parentName) {
    return toPlain(record?.[parentName]) || null;
}

function matchesAccount(record, parentName, accountId) {
    if (accountId === undefined || accountId === null || accountId === '') return true;
    const parent = getParent(record, parentName);
    if (!parent || parent.accountId === undefined || parent.accountId === null) return true;
    return Number(parent.accountId) === Number(accountId);
}

function isCurrentParentVersion(record, parentName) {
    const parent = getParent(record, parentName);
    if (!parent || parent.currentVersionId === undefined || parent.currentVersionId === null) return false;
    return Number(parent.currentVersionId) === Number(record?.id);
}

function matchesCondition(condition, value) {
    if (!condition) return true;
    if (Array.isArray(condition)) {
        if (condition.length === 0) return true;
        return condition.map(normalizeComparable).includes(normalizeComparable(value));
    }
    if (Array.isArray(condition.names)) return matchesCondition(condition.names, value);
    if (Array.isArray(condition.values)) return matchesCondition(condition.values, value);
    if (condition.equals !== undefined) return normalizeComparable(condition.equals) === normalizeComparable(value);
    return true;
}

function isRefundContext(options = {}) {
    const scenario = normalizeComparable(options.scenario);
    const category = normalizeComparable(options.category);
    return category === 'account_refund'
        || [
            'billing_refund_cancellation_dispute',
            'refund_request',
            'dispute_rejected_refund',
            'downgrade_refund',
            'effect_unsatisfied_refund',
            'technical_refund',
            'billing_cancel_refund',
        ].includes(scenario);
}

function matchesScenario(row, options = {}) {
    if (!options.scenario) return true;
    const expected = normalizeComparable(options.scenario);
    const actual = normalizeComparable(row.scenario);
    if (actual === expected) return true;
    if (!isRefundContext(options)) return false;
    return [
        'billing_refund_cancellation_dispute',
        'refund_request',
        'dispute_rejected_refund',
        'downgrade_refund',
        'effect_unsatisfied_refund',
        'technical_refund',
        'billing_cancel_refund',
    ].includes(actual);
}

function matchesRiskLevel(row, options = {}) {
    if (!options.riskLevel) return true;
    const expected = normalizeComparable(options.riskLevel);
    const actual = normalizeComparable(row.riskLevel);
    if (actual === expected) return true;
    // Refund operator knowledge is intentionally high-risk, but classifiers may
    // label ordinary refund emails as medium. Keep the refund knowledge usable
    // while still relying on edit-required approval before anything can send.
    return isRefundContext(options) && actual === 'high';
}

function isEffective(record, now = new Date()) {
    const current = now instanceof Date ? now.getTime() : new Date(now).getTime();
    if (!Number.isFinite(current)) return false;

    const effectiveFrom = record.effectiveFrom ? new Date(record.effectiveFrom).getTime() : null;
    if (effectiveFrom && effectiveFrom > current) return false;

    const expiresAt = record.expiresAt ? new Date(record.expiresAt).getTime() : null;
    if (expiresAt && expiresAt <= current) return false;

    return true;
}

async function loadPublishedRuleVersions(options = {}) {
    const models = options.models || require('../../models');
    const { AutomationRuleVersion, AutomationRule } = models;
    const rows = await AutomationRuleVersion.findAll({
        where: { status: 'published' },
        include: buildParentInclude(AutomationRule, 'rule', options.accountId),
        order: [
            ['priority', 'ASC'],
            ['id', 'ASC'],
        ],
    });

    return rows
        .map(toPlain)
        .filter(row => normalizeStatus(row.status) === 'published')
        .filter(row => matchesAccount(row, 'rule', options.accountId))
        .filter(row => isCurrentParentVersion(row, 'rule'))
        .sort((left, right) => {
            const priorityDelta = (Number(left.priority) || 100) - (Number(right.priority) || 100);
            if (priorityDelta !== 0) return priorityDelta;
            return (Number(left.id) || 0) - (Number(right.id) || 0);
        });
}

async function loadPublishedTemplateVersions(options = {}) {
    const models = options.models || require('../../models');
    const { ReplyTemplateVersion, ReplyTemplate } = models;
    const rows = await ReplyTemplateVersion.findAll({
        where: { status: 'published' },
        include: buildParentInclude(ReplyTemplate, 'template', options.accountId),
        order: [['id', 'ASC']],
    });

    return rows
        .map(toPlain)
        .filter(row => normalizeStatus(row.status) === 'published')
        .filter(row => matchesAccount(row, 'template', options.accountId))
        .filter(row => isCurrentParentVersion(row, 'template'));
}

async function loadPublishedKnowledgeVersions(options = {}) {
    const models = options.models || require('../../models');
    const { AutoReplyKnowledgeVersion } = models;
    const rows = await AutoReplyKnowledgeVersion.findAll({
        where: { status: 'published' },
        order: [
            ['publishedAt', 'DESC'],
            ['id', 'DESC'],
        ],
    });

    return rows
        .map(toPlain)
        .filter(row => normalizeStatus(row.status) === 'published')
        .filter(row => isEffective(row, options.now || new Date()))
        .filter(row => {
            if (!hasOwn(options, 'product')) return true;
            const product = normalizeComparable(options.product);
            if (!product) return !normalizeComparable(row.product);
            return normalizeComparable(row.product) === product;
        })
        .filter(row => matchesScenario(row, options))
        .filter(row => matchesRiskLevel(row, options))
        .filter(row => matchesCondition(row.categoryCondition, options.category));
}

module.exports = {
    loadPublishedKnowledgeVersions,
    loadPublishedRuleVersions,
    loadPublishedTemplateVersions,
    _internal: {
        isEffective,
        buildParentInclude,
        isCurrentParentVersion,
        isRefundContext,
        matchesAccount,
        matchesCondition,
        matchesRiskLevel,
        matchesScenario,
        toPlain,
    },
};
