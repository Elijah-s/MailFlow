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
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../services/mailAccountLifecycleService');

const router = express.Router();

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function toNullableText(value) {
    const text = String(value || '').trim();
    return text ? text : null;
}

const MAX_COPY_BATCH_SIZE = 200;
const MAX_COPY_REPLACEMENTS = 20;
const MAX_REPLACEMENT_TOKEN_LENGTH = 200;
const MAX_FAQ_TITLE_LENGTH = 200;
const COPY_LOCK_NAMESPACE = 7721;

function parsePositiveInt(value, fieldName) {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value <= 0) {
            throw new Error(`${fieldName} 无效`);
        }
        return value;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^[1-9]\d*$/.test(trimmed)) {
            throw new Error(`${fieldName} 无效`);
        }
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
            throw new Error(`${fieldName} 无效`);
        }
        return parsed;
    }
    throw new Error(`${fieldName} 无效`);
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTitleKey(value) {
    return String(value || '').trim().toLowerCase();
}

function normalizeCopyReplacements(rawReplacements) {
    if (rawReplacements === undefined || rawReplacements === null) {
        return [];
    }
    if (!Array.isArray(rawReplacements)) {
        throw new Error('替换规则必须是数组');
    }
    if (rawReplacements.length > MAX_COPY_REPLACEMENTS) {
        throw new Error(`替换规则最多支持 ${MAX_COPY_REPLACEMENTS} 条`);
    }

    const deduped = new Map();
    for (const entry of rawReplacements) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new Error('替换规则格式无效');
        }
        if (typeof entry.from !== 'string' || typeof entry.to !== 'string') {
            throw new Error('替换规则的原文和替换词必须是文本');
        }
        const from = entry.from.trim();
        if (!from) {
            continue;
        }
        if (from.length > MAX_REPLACEMENT_TOKEN_LENGTH || entry.to.length > MAX_REPLACEMENT_TOKEN_LENGTH) {
            throw new Error(`替换规则单条长度不能超过 ${MAX_REPLACEMENT_TOKEN_LENGTH} 个字符`);
        }
        const key = from.toLowerCase();
        // Keep last rule for duplicate case-insensitive `from` keys
        deduped.delete(key);
        deduped.set(key, { from, to: entry.to });
    }
    return [...deduped.values()];
}

function buildReplacementMatcher(rules) {
    if (!Array.isArray(rules) || rules.length === 0) return null;
    const lookup = new Map();
    for (const rule of rules) {
        lookup.set(rule.from.toLowerCase(), rule.to);
    }
    const sorted = [...rules]
        .sort((a, b) => b.from.length - a.from.length)
        .map(rule => escapeRegExp(rule.from));
    return {
        regex: new RegExp(sorted.join('|'), 'gi'),
        lookup,
    };
}

function applyReplacementMatcher(text, matcher) {
    if (typeof text !== 'string' || !text || !matcher) return text;
    return text.replace(matcher.regex, match => {
        const replacement = matcher.lookup.get(match.toLowerCase());
        return replacement === undefined ? match : replacement;
    });
}

function truncateByCodePoints(text, maxLength) {
    const chars = Array.from(String(text || ''));
    if (chars.length <= maxLength) return chars.join('');
    return chars.slice(0, Math.max(0, maxLength)).join('').trimEnd();
}

function buildUniqueCopyTitle(baseTitle, existingTitleKeys) {
    const cleanBase = String(baseTitle || '').trim();
    if (!existingTitleKeys.has(normalizeTitleKey(cleanBase))) {
        return cleanBase;
    }
    for (let index = 1; index <= 1000; index += 1) {
        const suffix = index === 1 ? ' (副本)' : ` (副本 ${index})`;
        const suffixLength = Array.from(suffix).length;
        const truncatedBase = truncateByCodePoints(cleanBase, MAX_FAQ_TITLE_LENGTH - suffixLength) || 'FAQ';
        const candidate = `${truncatedBase}${suffix}`;
        if (!existingTitleKeys.has(normalizeTitleKey(candidate))) {
            return candidate;
        }
    }
    throw new Error(`无法为「${cleanBase}」生成唯一副本标题`);
}

function parseCopyFaqRequest(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('请求参数格式无效');
    }
    const sourceAccountId = parsePositiveInt(body.sourceAccountId, 'sourceAccountId');
    const targetAccountId = parsePositiveInt(body.targetAccountId, 'targetAccountId');
    if (sourceAccountId === targetAccountId) {
        throw new Error('来源业务线和目标业务线不能相同');
    }

    if (!Array.isArray(body.faqIds) || body.faqIds.length === 0) {
        throw new Error('请至少选择一条要搬运的 FAQ');
    }
    if (body.faqIds.length > MAX_COPY_BATCH_SIZE) {
        throw new Error(`单次最多搬运 ${MAX_COPY_BATCH_SIZE} 条 FAQ`);
    }
    const uniqueFaqIds = [...new Set(body.faqIds.map(id => parsePositiveInt(id, 'faqIds')))];

    const duplicateMode = body.duplicateMode === undefined ? 'skip' : String(body.duplicateMode).trim();
    if (duplicateMode !== 'skip' && duplicateMode !== 'keep') {
        throw new Error('duplicateMode 参数无效');
    }

    const targetEnabledMode = body.targetEnabledMode === undefined ? 'enable' : String(body.targetEnabledMode).trim();
    if (targetEnabledMode !== 'enable' && targetEnabledMode !== 'disable' && targetEnabledMode !== 'preserve') {
        throw new Error('targetEnabledMode 参数无效');
    }

    const replacements = normalizeCopyReplacements(body.replacements);

    return {
        sourceAccountId,
        targetAccountId,
        uniqueFaqIds,
        duplicateMode,
        targetEnabledMode,
        replacements,
    };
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
        attributes: ['id', 'email', 'externalCode', 'removedAt'],
    });
    return assertMailAccountOperational(account);
}

router.get('/reply-faqs/available', authMiddleware, requireReplyFaqUse, async (req, res) => {
    try {
        const emailId = parseInteger(req.query.emailId, 'emailId');
        const email = await Email.findByPk(emailId, {
            attributes: ['id', 'accountId'],
            include: [{
                model: MailAccount,
                attributes: ['id', 'email', 'externalCode', 'removedAt'],
            }],
        });

        if (!email) {
            return res.status(404).json({ error: '邮件不存在' });
        }

        const account = email.MailAccount
            ? assertMailAccountOperational(email.MailAccount)
            : await ensureAccountExists(email.accountId);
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
        if (sendLifecycleError(res, error)) return;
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
        if (sendLifecycleError(res, error)) return;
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
        if (sendLifecycleError(res, error)) return;
        console.error('[ReplyFaqs] create error:', error);
        return res.status(400).json({ error: error.message || '创建 FAQ 失败' });
    }
});

router.post('/reply-faqs/manage/copy', authMiddleware, requireReplyFaqManage, async (req, res) => {
    try {
        const {
            sourceAccountId,
            targetAccountId,
            uniqueFaqIds,
            duplicateMode,
            targetEnabledMode,
            replacements,
        } = parseCopyFaqRequest(req.body);

        const [sourceAccount, targetAccount] = await Promise.all([
            ensureAccountExists(sourceAccountId),
            ensureAccountExists(targetAccountId),
        ]);
        const actorUserId = Number(req.user?.userId || req.user?.id || 0) || null;
        const matcher = buildReplacementMatcher(replacements);
        const sourceLabel = sourceAccount.externalCode || sourceAccount.email;
        const copiedAt = new Date().toISOString();

        const txResult = await sequelize.transaction(async (transaction) => {
            if (typeof sequelize.query === 'function'
                && (typeof sequelize.getDialect !== 'function' || sequelize.getDialect() === 'postgres')) {
                await sequelize.query('SELECT pg_advisory_xact_lock(:namespace, :accountId)', {
                    replacements: { namespace: COPY_LOCK_NAMESPACE, accountId: targetAccountId },
                    transaction,
                });
            }

            const sourceWhere = buildFaqWhere({
                accountId: sourceAccountId,
                enabled: null,
                includeDeleted: false,
            });
            sourceWhere.id = { [Op.in]: uniqueFaqIds };

            const sourceFaqs = await ReplyFaq.findAll({
                where: sourceWhere,
                order: [['sortOrder', 'ASC'], ['updatedAt', 'DESC'], ['id', 'DESC']],
                transaction,
            });

            if (sourceFaqs.length !== uniqueFaqIds.length) {
                throw new Error('部分所选 FAQ 不存在、不属于来源业务线或已删除，请刷新后重试');
            }

            const existingTargetFaqs = await ReplyFaq.findAll({
                attributes: ['id', 'title', 'sortOrder'],
                where: buildFaqWhere({
                    accountId: targetAccountId,
                    enabled: null,
                    includeDeleted: false,
                }),
                transaction,
            });

            const existingTitleKeys = new Set(existingTargetFaqs.map(item => normalizeTitleKey(item.title)));
            let nextSortOrder = existingTargetFaqs.length > 0
                ? Math.max(...existingTargetFaqs.map(item => Number(item.sortOrder || 0))) + 1
                : 0;

            const rowsToCreate = [];
            const skipped = [];

            for (const sourceFaq of sourceFaqs) {
                const rawTitle = applyReplacementMatcher(String(sourceFaq.title || ''), matcher).trim();
                if (!rawTitle) {
                    throw new Error(`FAQ「${sourceFaq.title}」替换后标题为空，请调整替换规则`);
                }
                if (Array.from(rawTitle).length > MAX_FAQ_TITLE_LENGTH) {
                    throw new Error(`FAQ「${sourceFaq.title}」替换后标题超过 ${MAX_FAQ_TITLE_LENGTH} 个字符，请调整替换规则`);
                }

                const nextBody = applyReplacementMatcher(String(sourceFaq.body || ''), matcher);
                if (!nextBody.trim()) {
                    throw new Error(`FAQ「${sourceFaq.title}」替换后正文为空，请调整替换规则`);
                }

                const replacedBodyZh = sourceFaq.bodyZh
                    ? toNullableText(applyReplacementMatcher(String(sourceFaq.bodyZh), matcher))
                    : null;
                const nextKeywords = normalizeKeywords(
                    normalizeKeywords(sourceFaq.keywords).map(keyword => applyReplacementMatcher(keyword, matcher))
                );

                const titleKey = normalizeTitleKey(rawTitle);
                let finalTitle = rawTitle;
                if (existingTitleKeys.has(titleKey)) {
                    if (duplicateMode === 'skip') {
                        skipped.push({
                            sourceFaqId: Number(sourceFaq.id),
                            title: rawTitle,
                            reason: 'duplicate_title',
                        });
                        continue;
                    }
                    finalTitle = buildUniqueCopyTitle(rawTitle, existingTitleKeys);
                }

                existingTitleKeys.add(normalizeTitleKey(finalTitle));

                const nextEnabled = targetEnabledMode === 'enable'
                    ? true
                    : targetEnabledMode === 'disable'
                        ? false
                        : Boolean(sourceFaq.enabled);

                rowsToCreate.push({
                    accountId: targetAccountId,
                    category: toNullableText(sourceFaq.category),
                    title: finalTitle,
                    body: nextBody,
                    bodyZh: replacedBodyZh,
                    keywords: nextKeywords,
                    sortOrder: nextSortOrder,
                    enabled: nextEnabled,
                    metadata: {
                        copiedFrom: {
                            accountId: Number(sourceAccount.id),
                            accountLabel: sourceLabel,
                            faqId: Number(sourceFaq.id),
                            copiedAt,
                        },
                    },
                    createdBy: actorUserId,
                    updatedBy: actorUserId,
                });
                nextSortOrder += 1;
            }

            if (rowsToCreate.length === 0) {
                return { createdIds: [], skipped };
            }

            const createdFaqs = await ReplyFaq.bulkCreate(rowsToCreate, {
                transaction,
                returning: true,
            });

            const revisionRows = createdFaqs.map(createdFaq => ({
                faqId: createdFaq.id,
                revision: 1,
                snapshot: buildFaqSnapshot(createdFaq),
                changeType: 'create',
                changeSummary: `从 ${sourceLabel} 搬运创建`,
                createdBy: actorUserId,
            }));

            await ReplyFaqRevision.bulkCreate(revisionRows, { transaction });

            return {
                createdIds: createdFaqs.map(item => Number(item.id)),
                skipped,
            };
        });

        let createdItems = [];
        if (txResult.createdIds.length > 0) {
            const loaded = await ReplyFaq.findAll({
                where: { id: { [Op.in]: txResult.createdIds } },
                include: [
                    { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
                    { model: User, as: 'creator', attributes: ['id', 'displayName'] },
                    { model: User, as: 'updater', attributes: ['id', 'displayName'] },
                ],
                order: [['sortOrder', 'ASC'], ['id', 'ASC']],
            });
            createdItems = loaded.map(serializeFaq);
        }

        return res.status(201).json({
            sourceAccount: {
                id: Number(sourceAccount.id),
                email: sourceAccount.email,
                externalCode: sourceAccount.externalCode || null,
            },
            targetAccount: {
                id: Number(targetAccount.id),
                email: targetAccount.email,
                externalCode: targetAccount.externalCode || null,
            },
            createdCount: createdItems.length,
            skippedCount: txResult.skipped.length,
            items: createdItems,
            skipped: txResult.skipped,
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[ReplyFaqs] copy error:', error);
        return res.status(400).json({ error: error.message || '搬运 FAQ 失败' });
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
        await ensureAccountExists(faq.accountId);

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
        if (sendLifecycleError(res, error)) return;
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
        await ensureAccountExists(faq.accountId);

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
        if (sendLifecycleError(res, error)) return;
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
        if (sendLifecycleError(res, error)) return;
        console.error('[ReplyFaqs] rollback error:', error);
        return res.status(400).json({ error: error.message || '回滚 FAQ 失败' });
    }
});

module.exports = router;
