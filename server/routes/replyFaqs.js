const express = require('express');
const { Op, where: sequelizeWhere, cast, col, literal } = require('sequelize');
const {
    sequelize,
    ReplyFaq,
    ReplyFaqRevision,
    Email,
    MailAccount,
    User,
} = require('../models');
const { authMiddleware } = require('../middleware/auth');
const {
    requireReplyFaqUse,
    requireReplyFaqManage,
} = require('../middleware/permissions');

const router = express.Router();

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function toNullableText(value) {
    const text = String(value || '').trim();
    return text ? text : null;
}

function parseInteger(value, fieldName) {
    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isFinite(parsed)) {
        throw new Error(`${fieldName} 无效`);
    }
    return parsed;
}

function parseOptionalBoolean(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
    throw new Error('enabled 参数无效');
}

function normalizeKeywords(value) {
    if (Array.isArray(value)) {
        return [...new Set(value
            .map(item => String(item || '').trim())
            .filter(Boolean))];
    }

    if (typeof value === 'string') {
        return [...new Set(value
            .split(/[\n,，;]/)
            .map(item => item.trim())
            .filter(Boolean))];
    }

    return [];
}

function buildFaqSnapshot(source) {
    const faq = source?.toJSON ? source.toJSON() : source;
    return {
        accountId: Number(faq.accountId),
        category: toNullableText(faq.category),
        title: String(faq.title || '').trim(),
        body: String(faq.body || ''),
        bodyZh: toNullableText(faq.bodyZh),
        keywords: normalizeKeywords(faq.keywords),
        sortOrder: Number.isFinite(Number(faq.sortOrder)) ? Number(faq.sortOrder) : 0,
        enabled: Boolean(faq.enabled),
        metadata: faq.metadata && typeof faq.metadata === 'object' ? faq.metadata : {},
    };
}

function serializeFaq(source) {
    const faq = source?.toJSON ? source.toJSON() : source;
    return {
        id: Number(faq.id),
        accountId: Number(faq.accountId),
        category: faq.category || null,
        title: faq.title,
        body: faq.body,
        bodyZh: faq.bodyZh || null,
        keywords: normalizeKeywords(faq.keywords),
        sortOrder: Number(faq.sortOrder || 0),
        enabled: Boolean(faq.enabled),
        metadata: faq.metadata || {},
        createdAt: faq.createdAt,
        updatedAt: faq.updatedAt,
        account: faq.account ? {
            id: Number(faq.account.id),
            email: faq.account.email,
            externalCode: faq.account.externalCode || null,
        } : null,
        creator: faq.creator ? {
            id: Number(faq.creator.id),
            displayName: faq.creator.displayName,
        } : null,
        updater: faq.updater ? {
            id: Number(faq.updater.id),
            displayName: faq.updater.displayName,
        } : null,
    };
}

function serializeRevision(source) {
    const revision = source?.toJSON ? source.toJSON() : source;
    return {
        id: Number(revision.id),
        faqId: Number(revision.faqId),
        revision: Number(revision.revision),
        changeType: revision.changeType,
        changeSummary: revision.changeSummary || null,
        snapshot: revision.snapshot || {},
        createdAt: revision.createdAt,
        actor: revision.actor ? {
            id: Number(revision.actor.id),
            displayName: revision.actor.displayName,
        } : null,
    };
}

function buildSearchClause(queryText) {
    const q = String(queryText || '').trim();
    if (!q) return null;

    const like = `%${q}%`;
    return {
        [Op.or]: [
            { title: { [Op.iLike]: like } },
            { category: { [Op.iLike]: like } },
            { body: { [Op.iLike]: like } },
            { bodyZh: { [Op.iLike]: like } },
            sequelizeWhere(cast(col('keywords'), 'text'), { [Op.iLike]: like }),
        ],
    };
}

function buildFaqWhere({ accountId, q, category, enabled, includeDeleted = false }) {
    const where = { accountId };
    const and = [];

    if (enabled !== null) {
        where.enabled = enabled;
    }

    const normalizedCategory = String(category || '').trim();
    if (normalizedCategory) {
        where.category = normalizedCategory;
    }

    const searchClause = buildSearchClause(q);
    if (searchClause) {
        and.push(searchClause);
    }

    if (!includeDeleted) {
        and.push(sequelizeWhere(literal(`("ReplyFaq"."metadata"->>'deletedAt')`), null));
    }

    if (and.length > 0) {
        where[Op.and] = and;
    }

    return where;
}

function normalizeFaqCategoryOptions(rows) {
    return [...new Set((rows || [])
        .map(row => toNullableText(row?.category))
        .filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

async function loadAvailableCategories(accountId) {
    const rows = await ReplyFaq.findAll({
        attributes: ['category'],
        where: buildFaqWhere({
            accountId,
            enabled: true,
        }),
        raw: true,
    });

    return normalizeFaqCategoryOptions(rows);
}

function parseFaqPayload(body, { partial = false } = {}) {
    const payload = {};

    if (!partial || hasOwn(body, 'category')) {
        payload.category = toNullableText(body.category);
    }
    if (!partial || hasOwn(body, 'title')) {
        const title = String(body.title || '').trim();
        if (!title) throw new Error('标题不能为空');
        payload.title = title;
    }
    if (!partial || hasOwn(body, 'body')) {
        const replyBody = String(body.body || '');
        if (!replyBody.trim()) throw new Error('正文不能为空');
        payload.body = replyBody;
    }
    if (!partial || hasOwn(body, 'bodyZh')) {
        payload.bodyZh = toNullableText(body.bodyZh);
    }
    if (!partial || hasOwn(body, 'keywords')) {
        payload.keywords = normalizeKeywords(body.keywords);
    }
    if (!partial || hasOwn(body, 'sortOrder')) {
        const sortOrder = hasOwn(body, 'sortOrder') ? Number.parseInt(String(body.sortOrder), 10) : 0;
        if (!Number.isFinite(sortOrder)) throw new Error('排序值无效');
        payload.sortOrder = sortOrder;
    }
    if (!partial || hasOwn(body, 'enabled')) {
        if (typeof body.enabled !== 'boolean') throw new Error('启用状态无效');
        payload.enabled = body.enabled;
    }

    return payload;
}

async function getNextRevisionNumber(faqId, transaction) {
    const currentMax = await ReplyFaqRevision.max('revision', {
        where: { faqId },
        transaction,
    });
    return Number(currentMax || 0) + 1;
}

async function createRevision({ faq, changeType, changeSummary, actorUserId, transaction }) {
    return ReplyFaqRevision.create({
        faqId: faq.id,
        revision: await getNextRevisionNumber(faq.id, transaction),
        snapshot: buildFaqSnapshot(faq),
        changeType,
        changeSummary: toNullableText(changeSummary),
        createdBy: actorUserId || null,
    }, { transaction });
}

async function loadManageFaq(faqId) {
    return ReplyFaq.findByPk(faqId, {
        include: [
            { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
            { model: User, as: 'creator', attributes: ['id', 'displayName'] },
            { model: User, as: 'updater', attributes: ['id', 'displayName'] },
        ],
    });
}

async function ensureAccountExists(accountId) {
    const account = await MailAccount.findByPk(accountId, {
        attributes: ['id', 'email', 'externalCode'],
    });
    if (!account) {
        throw new Error('业务线账号不存在');
    }
    return account;
}

router.get('/reply-faqs/available', authMiddleware, requireReplyFaqUse, async (req, res) => {
    try {
        const emailId = parseInteger(req.query.emailId, 'emailId');
        const email = await Email.findByPk(emailId, {
            attributes: ['id', 'accountId'],
        });

        if (!email) {
            return res.status(404).json({ error: '邮件不存在' });
        }

        const account = await ensureAccountExists(email.accountId);
        const where = buildFaqWhere({
            accountId: email.accountId,
            q: req.query.q,
            category: req.query.category,
            enabled: true,
        });

        const [items, categories] = await Promise.all([
            ReplyFaq.findAll({
                where,
                order: [['sortOrder', 'ASC'], ['updatedAt', 'DESC'], ['id', 'DESC']],
            }),
            loadAvailableCategories(email.accountId),
        ]);

        return res.json({
            emailId,
            account: {
                id: Number(account.id),
                email: account.email,
                externalCode: account.externalCode || null,
            },
            items: items.map(serializeFaq),
            categories,
        });
    } catch (error) {
        console.error('[ReplyFaqs] available error:', error);
        return res.status(400).json({ error: error.message || '获取 FAQ 列表失败' });
    }
});

router.get('/reply-faqs/manage', authMiddleware, requireReplyFaqManage, async (req, res) => {
    try {
        const accountId = parseInteger(req.query.accountId, 'accountId');
        const enabled = parseOptionalBoolean(req.query.enabled);
        const account = await ensureAccountExists(accountId);

        const items = await ReplyFaq.findAll({
            where: buildFaqWhere({
                accountId,
                q: req.query.q,
                category: req.query.category,
                enabled,
            }),
            include: [
                { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
                { model: User, as: 'creator', attributes: ['id', 'displayName'] },
                { model: User, as: 'updater', attributes: ['id', 'displayName'] },
            ],
            order: [['sortOrder', 'ASC'], ['updatedAt', 'DESC'], ['id', 'DESC']],
        });

        return res.json({
            account: {
                id: Number(account.id),
                email: account.email,
                externalCode: account.externalCode || null,
            },
            items: items.map(serializeFaq),
        });
    } catch (error) {
        console.error('[ReplyFaqs] manage list error:', error);
        return res.status(400).json({ error: error.message || '获取 FAQ 管理列表失败' });
    }
});

router.post('/reply-faqs/manage', authMiddleware, requireReplyFaqManage, async (req, res) => {
    try {
        const accountId = parseInteger(req.body.accountId, 'accountId');
        await ensureAccountExists(accountId);
        const payload = parseFaqPayload(req.body);
        const actorUserId = Number(req.user?.userId || req.user?.id || 0) || null;

        const faqId = await sequelize.transaction(async (transaction) => {
            const faq = await ReplyFaq.create({
                accountId,
                ...payload,
                createdBy: actorUserId,
                updatedBy: actorUserId,
            }, { transaction });

            await createRevision({
                faq,
                changeType: 'create',
                changeSummary: req.body.changeSummary || '创建 FAQ',
                actorUserId,
                transaction,
            });

            return faq.id;
        });

        const faq = await loadManageFaq(faqId);
        return res.status(201).json({ item: serializeFaq(faq) });
    } catch (error) {
        console.error('[ReplyFaqs] create error:', error);
        return res.status(400).json({ error: error.message || '创建 FAQ 失败' });
    }
});

router.patch('/reply-faqs/manage/:id', authMiddleware, requireReplyFaqManage, async (req, res) => {
    try {
        const faqId = parseInteger(req.params.id, 'FAQ ID');
        const actorUserId = Number(req.user?.userId || req.user?.id || 0) || null;
        const faq = await ReplyFaq.findByPk(faqId);

        if (!faq) {
            return res.status(404).json({ error: 'FAQ 不存在' });
        }

        const payload = parseFaqPayload(req.body, { partial: true });
        if (Object.keys(payload).length === 0) {
            return res.status(400).json({ error: '没有可更新的字段' });
        }

        let changeType = 'update';
        if (Object.keys(payload).length === 1 && hasOwn(payload, 'enabled')) {
            changeType = payload.enabled ? 'enable' : 'disable';
        } else if (Object.keys(payload).length === 1 && hasOwn(payload, 'sortOrder')) {
            changeType = 'reorder';
        }

        await sequelize.transaction(async (transaction) => {
            await faq.update({
                ...payload,
                updatedBy: actorUserId,
            }, { transaction });

            await createRevision({
                faq,
                changeType,
                changeSummary: req.body.changeSummary || null,
                actorUserId,
                transaction,
            });
        });

        const updated = await loadManageFaq(faqId);
        return res.json({ item: serializeFaq(updated) });
    } catch (error) {
        console.error('[ReplyFaqs] update error:', error);
        return res.status(400).json({ error: error.message || '更新 FAQ 失败' });
    }
});

router.delete('/reply-faqs/manage/:id', authMiddleware, requireReplyFaqManage, async (req, res) => {
    try {
        const faqId = parseInteger(req.params.id, 'FAQ ID');
        const actorUserId = Number(req.user?.userId || req.user?.id || 0) || null;
        const faq = await ReplyFaq.findByPk(faqId);

        if (!faq) {
            return res.status(404).json({ error: 'FAQ 不存在' });
        }

        if (faq.metadata?.deletedAt) {
            return res.status(409).json({ error: 'FAQ 已删除' });
        }

        await sequelize.transaction(async (transaction) => {
            await faq.update({
                enabled: false,
                metadata: {
                    ...(faq.metadata && typeof faq.metadata === 'object' ? faq.metadata : {}),
                    deletedAt: new Date().toISOString(),
                    deletedBy: actorUserId,
                },
                updatedBy: actorUserId,
            }, { transaction });

            await createRevision({
                faq,
                changeType: 'delete',
                changeSummary: req.body?.changeSummary || '删除 FAQ',
                actorUserId,
                transaction,
            });
        });

        const deleted = await loadManageFaq(faqId);
        return res.json({ item: serializeFaq(deleted) });
    } catch (error) {
        console.error('[ReplyFaqs] delete error:', error);
        return res.status(400).json({ error: error.message || '删除 FAQ 失败' });
    }
});

router.get('/reply-faqs/manage/:id/revisions', authMiddleware, requireReplyFaqManage, async (req, res) => {
    try {
        const faqId = parseInteger(req.params.id, 'FAQ ID');
        const faq = await ReplyFaq.findByPk(faqId, {
            attributes: ['id'],
        });

        if (!faq) {
            return res.status(404).json({ error: 'FAQ 不存在' });
        }

        const items = await ReplyFaqRevision.findAll({
            where: { faqId },
            include: [
                { model: User, as: 'actor', attributes: ['id', 'displayName'] },
            ],
            order: [['revision', 'DESC']],
        });

        return res.json({ items: items.map(serializeRevision) });
    } catch (error) {
        console.error('[ReplyFaqs] revisions error:', error);
        return res.status(400).json({ error: error.message || '获取 FAQ 历史失败' });
    }
});

router.post('/reply-faqs/manage/:id/revisions/:revision/rollback', authMiddleware, requireReplyFaqManage, async (req, res) => {
    try {
        const faqId = parseInteger(req.params.id, 'FAQ ID');
        const revisionNumber = parseInteger(req.params.revision, 'revision');
        const actorUserId = Number(req.user?.userId || req.user?.id || 0) || null;

        const faq = await ReplyFaq.findByPk(faqId);
        if (!faq) {
            return res.status(404).json({ error: 'FAQ 不存在' });
        }

        const targetRevision = await ReplyFaqRevision.findOne({
            where: {
                faqId,
                revision: revisionNumber,
            },
        });

        if (!targetRevision) {
            return res.status(404).json({ error: '历史版本不存在' });
        }

        const snapshot = targetRevision.snapshot || {};
        await ensureAccountExists(snapshot.accountId || faq.accountId);

        await sequelize.transaction(async (transaction) => {
            await faq.update({
                accountId: parseInteger(snapshot.accountId, 'accountId'),
                category: toNullableText(snapshot.category),
                title: String(snapshot.title || '').trim(),
                body: String(snapshot.body || ''),
                bodyZh: toNullableText(snapshot.bodyZh),
                keywords: normalizeKeywords(snapshot.keywords),
                sortOrder: Number.isFinite(Number(snapshot.sortOrder)) ? Number(snapshot.sortOrder) : 0,
                enabled: Boolean(snapshot.enabled),
                metadata: snapshot.metadata && typeof snapshot.metadata === 'object' ? snapshot.metadata : {},
                updatedBy: actorUserId,
            }, { transaction });

            await createRevision({
                faq,
                changeType: 'rollback',
                changeSummary: req.body?.changeSummary || `回滚到版本 ${revisionNumber}`,
                actorUserId,
                transaction,
            });
        });

        const updated = await loadManageFaq(faqId);
        return res.json({ item: serializeFaq(updated) });
    } catch (error) {
        console.error('[ReplyFaqs] rollback error:', error);
        return res.status(400).json({ error: error.message || '回滚 FAQ 失败' });
    }
});

module.exports = router;
