const express = require('express');
const router = express.Router();
const { AnalyticsReport, AuditLog, MailAccount, sequelize } = require('../../models');
const { acquireTransactionAdvisoryLock } = require('../../services/dbLocks');
const { authMiddleware, strictAuthMiddleware } = require('../../middleware/auth');
const { requirePermission, hasPermission, PERMISSIONS } = require('../../middleware/permissions');
const { reportLimiter, shareLimiter } = require('../../middleware/rateLimit');
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    assertAnalyticsAccountAccess,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
const {
    generateSecureShareToken,
    parseShareExpiryDays,
    buildShareState,
    sanitizeSharedAnalysisText,
    sanitizeSharedReportData,
    sanitizeSharedSnapshotMeta,
} = require('../../services/analyticsShareSerializer');
const { buildIncomingInboxEmailWhere } = require('../../utils/inScope');
const {
    calculateRetentionStats,
    buildPeriodContext,
    validAnalysis,
    getAccountLabel,
    getReportStaleness,
    getSnapshotMetaForReport,
    loadOperationalAnalyticsAccount,
} = require('./shared');

const accountInclude = [{ model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode', 'removedAt'] }];

function validVersion(value) {
    if (value === undefined) return true;
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10));
}

function hasEditedAnalysis(report) {
    return Boolean(report.editedAnalysis && String(report.editedAnalysis).trim());
}

function version(report) {
    return { id: report.id, updatedAt: report.updatedAt, hasEditedAnalysis: hasEditedAnalysis(report) };
}

function conflict(report) {
    return {
        error: '报告已被更新或删除，请核对最新版本。',
        code: 'REPORT_CONFLICT',
        currentReport: report ? version(report) : null,
    };
}

function versionChanged(report, expectedUpdatedAt) {
    return expectedUpdatedAt !== undefined && Date.parse(expectedUpdatedAt) !== new Date(report.updatedAt).getTime();
}

function parseReportIdParam(rawId) {
    if (!/^[1-9][0-9]*$/.test(String(rawId || '')) || !Number.isSafeInteger(Number(rawId))) {
        return null;
    }
    return Number(rawId);
}

function buildPreservedShareValues(existingReport, now = new Date()) {
    if (!existingReport) {
        return {
            shareToken: null,
            shareExpiresAt: null,
            shareCreatedAt: null,
            shareCreatedBy: null,
            shareRevokedAt: null,
            shareRevokedBy: null,
        };
    }
    const nowMs = now.getTime();
    const expiresMs = existingReport.shareExpiresAt ? new Date(existingReport.shareExpiresAt).getTime() : null;
    const isActive = Boolean(
        existingReport.shareToken
        && !existingReport.shareRevokedAt
        && expiresMs !== null
        && Number.isFinite(expiresMs)
        && expiresMs > nowMs
    );
    if (isActive) {
        return {};
    }
    // If expired (and not revoked), clear shareToken while preserving shareExpiresAt so expiry history stays visible.
    if (existingReport.shareToken) {
        return { shareToken: null };
    }
    return {};
}

function shareResponseHeadersMiddleware(req, res, next) {
    res.set('Cache-Control', 'no-store, private');
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    next();
}

function requireShareAuth(req, res, next) {
    const originalStatus = res.status.bind(res);
    const originalJson = res.json.bind(res);
    let interceptedStatus = null;

    res.status = (code) => {
        interceptedStatus = code;
        return originalStatus(code);
    };
    res.json = (body) => {
        res.status = originalStatus;
        res.json = originalJson;
        if (interceptedStatus === 401) {
            return originalJson({
                code: 'AUTH_REQUIRED',
                error: '登录已过期，请重新登录后再打开此链接',
            });
        }
        return originalJson(body);
    };

    const restoreAndNext = (err) => {
        res.status = originalStatus;
        res.json = originalJson;
        return next(err);
    };

    return strictAuthMiddleware(req, res, restoreAndNext);
}

function changeReport(id, expectedUpdatedAt, user, change) {
    return sequelize.transaction(async transaction => {
        const report = await AnalyticsReport.findByPk(id, {
            include: accountInclude,
            transaction,
            // Only lock the report, never the nullable side of the account join.
            lock: transaction.LOCK && { level: transaction.LOCK.UPDATE, of: AnalyticsReport },
        });
        if (!report) return expectedUpdatedAt ? conflict(null) : null;
        assertMailAccountOperational(report.account);
        await assertAnalyticsAccountAccess(user, report.accountId, { account: report.account, transaction });
        if (versionChanged(report, expectedUpdatedAt)) return conflict(report);
        return change(report, transaction);
    });
}

router.post('/save-report', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), reportLimiter, async (req, res) => {
    try {
        const { accountId, dateRangeStart, dateRangeEnd, reportData, snapshotMeta, analysis, model,
            editedAnalysis, replaceEditedAnalysis = false, expectedReportId, expectedUpdatedAt } = req.body;
        if (!accountId || !dateRangeStart || !dateRangeEnd || typeof dateRangeStart !== 'string' || typeof dateRangeEnd !== 'string') {
            return res.status(400).json({ error: '请选择有效的邮箱和报告周期' });
        }
        buildPeriodContext({ weekStart: dateRangeStart, weekEnd: dateRangeEnd });
        if (!validAnalysis(analysis) || (editedAnalysis !== undefined && !validAnalysis(editedAnalysis))) {
            return res.status(400).json({ error: '请输入有效的报告正文' });
        }
        if (typeof replaceEditedAnalysis !== 'boolean' || !validVersion(expectedUpdatedAt)
            || (expectedReportId != null && (!Number.isSafeInteger(expectedReportId) || expectedReportId < 1))) {
            return res.status(400).json({ error: '报告版本或确认参数无效' });
        }
        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });
        const accountIdNum = Number(account.id);
        const result = await sequelize.transaction(async transaction => {
            // A row lock alone cannot protect the first save of an empty period.
            await acquireTransactionAdvisoryLock(sequelize, `analytics-report:${accountIdNum}:${dateRangeStart}:${dateRangeEnd}`, transaction);
            const where = { accountId: accountIdNum, dateRangeStart, dateRangeEnd };
            let report = await AnalyticsReport.findOne({ where, transaction, lock: transaction.LOCK?.UPDATE, order: [['id', 'DESC']] });
            if (report) {
                if ((expectedReportId !== undefined && expectedReportId !== report.id) || versionChanged(report, expectedUpdatedAt)) {
                    return conflict(report);
                }
                if (hasEditedAnalysis(report) && !replaceEditedAnalysis) {
                    return { error: '此报告包含人工编辑，请确认替换。', code: 'EDITED_ANALYSIS_CONFIRM_REQUIRED',
                        hasEditedAnalysis: true, updatedAt: report.updatedAt };
                }
            } else if (expectedReportId != null || expectedUpdatedAt !== undefined) {
                return conflict(null);
            }
            const editedAnalysisCleared = !!report && hasEditedAnalysis(report) && editedAnalysis === undefined;
            const values = {
                reportData,
                snapshotMeta,
                analysis,
                model,
                editedAnalysis: editedAnalysis ?? null,
                ...buildPreservedShareValues(report),
            };
            if (report) {
                await report.update(values, { transaction });
            } else {
                report = await AnalyticsReport.create({ ...where, ...values, createdBy: req.user?.id }, { transaction });
            }
            const shareState = buildShareState(report, { canManage: true });
            return {
                ...version(report),
                shareState,
                shareToken: shareState.shareToken,
                shareUrl: shareState.shareUrl,
                editedAnalysisCleared,
            };
        });
        return res.status(result.code ? 409 : 200).json(result);
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Save report error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '保存报告失败' });
    }
});

/**
 * GET /api/analytics/saved-report
 * 获取已保存的分析报告（用于页面加载时自动恢复）
 */
router.get('/saved-report', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { accountId, dateRangeStart, dateRangeEnd } = req.query;

        if (!accountId || !dateRangeStart || !dateRangeEnd) {
            return res.status(400).json({ error: 'accountId, dateRangeStart, dateRangeEnd are required' });
        }

        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });

        const report = await AnalyticsReport.findOne({
            where: { accountId: Number(account.id), dateRangeStart, dateRangeEnd },
            include: accountInclude,
            order: [['id', 'DESC']],
        });
        if (!report) return res.json({ found: false });
        const canManage = hasPermission(req.user, PERMISSIONS.ANALYTICS_MANAGE);
        res.json({ found: true, ...await reportDetails(report, undefined, false, { canManage }) });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Get saved report error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '获取保存报告失败' });
    }
});

/**
 * GET /api/analytics/share/:token
 * 获取分享的报告数据（严格会话校验 + analytics:view + 工号 + 业务线范围 + 有效期 + 严格字段白名单）
 */
router.get(
    '/share/:token',
    shareResponseHeadersMiddleware,
    shareLimiter,
    requireShareAuth,
    requirePermission('analytics:view'),
    async (req, res) => {
        try {
            const { token } = req.params;
            if (!token || typeof token !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(token)) {
                return res.status(404).json({
                    code: 'SHARE_LINK_UNAVAILABLE',
                    error: '该分享链接不存在、已过期或已被撤销',
                });
            }

            const report = await AnalyticsReport.findOne({
                where: { shareToken: token },
                include: accountInclude,
            });

            const nowMs = Date.now();
            const expiresAtMs = report?.shareExpiresAt ? new Date(report.shareExpiresAt).getTime() : null;
            const shareAvailable = Boolean(
                report
                && report.account
                && !report.account.removedAt
                && !report.shareRevokedAt
                && expiresAtMs !== null
                && Number.isFinite(expiresAtMs)
                && expiresAtMs > nowMs
            );

            const shareUnavailableBody = {
                code: 'SHARE_LINK_UNAVAILABLE',
                error: '该分享链接不存在、已过期、已被撤销，或您无权查看该业务线报表',
            };

            if (!shareAvailable) {
                return res.status(404).json(shareUnavailableBody);
            }

            try {
                await assertAnalyticsAccountAccess(req.user, report.accountId, { account: report.account });
            } catch (scopeError) {
                if (scopeError?.code === 'ANALYTICS_ACCOUNT_SCOPE_DENIED') {
                    // Return identical 404 SHARE_LINK_UNAVAILABLE to eliminate any token-existence oracle.
                    return res.status(404).json(shareUnavailableBody);
                }
                throw scopeError;
            }

            const rawAnalysis = hasEditedAnalysis(report) ? report.editedAnalysis : report.analysis;
            if (rawAnalysis && !validAnalysis(rawAnalysis)) {
                return res.status(404).json(shareUnavailableBody);
            }
            const analysis = rawAnalysis ? sanitizeSharedAnalysisText(rawAnalysis) : rawAnalysis;

            // Clone reportData before optional retentionStats enrichment, then pass through strict allowlist.
            const workingReportData = report.reportData && typeof report.reportData === 'object'
                ? JSON.parse(JSON.stringify(report.reportData))
                : null;

            if (workingReportData && Array.isArray(workingReportData.categoryStats)) {
                const refundCategory = workingReportData.categoryStats.find(
                    cat => cat && cat.category === 'account_refund'
                );
                if (refundCategory && !refundCategory.retentionStats) {
                    try {
                        const { Email } = require('../../models');
                        const { Op } = require('sequelize');
                        const { current } = buildPeriodContext({
                            weekStart: report.dateRangeStart,
                            weekEnd: report.dateRangeEnd,
                        });
                        const refundEmails = await Email.findAll({
                            where: buildIncomingInboxEmailWhere({
                                accountId: report.account.id,
                                receivedAt: {
                                    [Op.gte]: current.start,
                                    [Op.lt]: current.endExclusive,
                                },
                                category: 'account_refund',
                            }),
                            attributes: ['from', 'subject', 'body', 'receivedAt'],
                            order: [['receivedAt', 'ASC']],
                        });
                        if (refundEmails.length > 0) {
                            refundCategory.retentionStats = calculateRetentionStats(refundEmails);
                        }
                    } catch (calcError) {
                        console.error('[Analytics] Failed to calculate retentionStats for share:', calcError.message);
                    }
                }
            }

            const staleness = await getReportStaleness(report);
            const rawSnapshotMeta = getSnapshotMetaForReport(report);

            return res.json({
                id: report.id,
                accountLabel: report.account ? getAccountLabel(report.account.email) : 'Unknown',
                dateRangeStart: report.dateRangeStart,
                dateRangeEnd: report.dateRangeEnd,
                reportData: sanitizeSharedReportData(workingReportData),
                snapshotMeta: sanitizeSharedSnapshotMeta(rawSnapshotMeta),
                staleness,
                analysis,
                model: report.model,
                shareExpiresAt: new Date(expiresAtMs).toISOString(),
                createdAt: report.createdAt,
                updatedAt: report.updatedAt,
            });
        } catch (error) {
            if (sendLifecycleError(res, error)) return;
            if (sendAnalyticsScopeError(res, error)) return;
            console.error('[Analytics] Get shared report error:', error.message);
            return res.status(500).json({ error: '获取报告失败' });
        }
    }
);

/**
 * POST /api/analytics/report/:id/share
 * 按需签发或轮换分享链接（1/7/30 天，默认 7 天）
 */
router.post('/report/:id/share', strictAuthMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), reportLimiter, async (req, res) => {
    try {
        const reportId = parseReportIdParam(req.params.id);
        if (reportId === null) {
            return res.status(400).json({ error: '报告编号无效' });
        }
        const expiresInDays = parseShareExpiryDays(req.body?.expiresInDays);
        const now = new Date();
        const expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);

        const result = await sequelize.transaction(async transaction => {
            const report = await AnalyticsReport.findByPk(reportId, {
                include: accountInclude,
                transaction,
                lock: transaction.LOCK && { level: transaction.LOCK.UPDATE, of: AnalyticsReport },
            });
            if (!report) return null;
            assertMailAccountOperational(report.account);
            await assertAnalyticsAccountAccess(req.user, report.accountId, { account: report.account, transaction });

            const rotated = Boolean(report.shareToken);
            const nextToken = generateSecureShareToken();
            await report.update({
                shareToken: nextToken,
                shareExpiresAt: expiresAt,
                shareCreatedAt: now,
                shareCreatedBy: req.user.id,
                shareRevokedAt: null,
                shareRevokedBy: null,
            }, { transaction });

            await AuditLog.create({
                action: 'analytics_report_share_issued',
                userId: req.user.id,
                username: req.user.username || null,
                ipAddress: req.ip || null,
                userAgent: req.headers?.['user-agent'] ? String(req.headers['user-agent']).slice(0, 255) : null,
                details: {
                    reportId: report.id,
                    accountId: report.accountId,
                    expiresInDays,
                    shareExpiresAt: expiresAt.toISOString(),
                    rotated,
                },
                success: true,
                resource: 'analytics_report',
                resourceId: report.id,
            }, { transaction });

            const shareState = buildShareState(report, { canManage: true, now });
            return {
                ...version(report),
                shareState,
                shareToken: shareState.shareToken,
                shareUrl: shareState.shareUrl,
            };
        });

        if (!result) return res.status(404).json({ error: '报告不存在' });
        return res.json(result);
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        if (error.statusCode) {
            return res.status(error.statusCode).json({ error: error.message, code: error.code });
        }
        console.error('[Analytics] Issue report share error:', error);
        return res.status(500).json({ error: '生成分享链接失败' });
    }
});

/**
 * DELETE /api/analytics/report/:id/share
 * 立即撤销报告分享链接
 */
router.delete('/report/:id/share', strictAuthMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), async (req, res) => {
    try {
        const reportId = parseReportIdParam(req.params.id);
        if (reportId === null) {
            return res.status(400).json({ error: '报告编号无效' });
        }
        const now = new Date();

        const result = await sequelize.transaction(async transaction => {
            const report = await AnalyticsReport.findByPk(reportId, {
                include: accountInclude,
                transaction,
                lock: transaction.LOCK && { level: transaction.LOCK.UPDATE, of: AnalyticsReport },
            });
            if (!report) return null;
            assertMailAccountOperational(report.account);
            await assertAnalyticsAccountAccess(req.user, report.accountId, { account: report.account, transaction });

            const hadActiveShare = Boolean(report.shareToken);
            await report.update({
                shareToken: null,
                shareExpiresAt: null,
                shareRevokedAt: now,
                shareRevokedBy: req.user.id,
            }, { transaction });

            await AuditLog.create({
                action: 'analytics_report_share_revoked',
                userId: req.user.id,
                username: req.user.username || null,
                ipAddress: req.ip || null,
                userAgent: req.headers?.['user-agent'] ? String(req.headers['user-agent']).slice(0, 255) : null,
                details: {
                    reportId: report.id,
                    accountId: report.accountId,
                    hadActiveShare,
                },
                success: true,
                resource: 'analytics_report',
                resourceId: report.id,
            }, { transaction });

            const shareState = buildShareState(report, { canManage: true, now });
            return {
                ...version(report),
                shareState,
                shareToken: null,
                shareUrl: null,
            };
        });

        if (!result) return res.status(404).json({ error: '报告不存在' });
        return res.json(result);
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Revoke report share error:', error);
        return res.status(500).json({ error: '撤销分享链接失败' });
    }
});

/**
 * PUT /api/analytics/report/:id
 * 更新报告内容（手动编辑）
 */
router.put('/report/:id', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), async (req, res) => {
    try {
        const reportId = parseReportIdParam(req.params.id);
        if (reportId === null) {
            return res.status(400).json({ error: '报告编号无效' });
        }
        const { editedAnalysis, expectedUpdatedAt } = req.body;
        if (!validAnalysis(editedAnalysis) || !validVersion(expectedUpdatedAt)) {
            return res.status(400).json({ error: '报告正文或版本无效' });
        }
        const result = await changeReport(reportId, expectedUpdatedAt, req.user, async (report, transaction) => {
            await report.update({ editedAnalysis, ...buildPreservedShareValues(report) }, { transaction });
            const shareState = buildShareState(report, { canManage: true });
            return {
                ...version(report),
                editedAnalysis: report.editedAnalysis,
                shareState,
                shareToken: shareState.shareToken,
                shareUrl: shareState.shareUrl,
            };
        });
        if (!result) return res.status(404).json({ error: '报告不存在' });
        res.status(result.code ? 409 : 200).json(result);
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Update report error:', error);
        res.status(500).json({ error: '更新报告失败' });
    }
});

async function reportDetails(report, baselines, summaryOnly = false, { canManage = false } = {}) {
    const edited = summaryOnly ? report.get?.('hasEditedAnalysis') ?? hasEditedAnalysis(report) : hasEditedAnalysis(report);
    const shareState = buildShareState(report, { canManage });
    return {
        id: report.id,
        accountLabel: report.account ? getAccountLabel(report.account.email) : 'Unknown',
        dateRangeStart: report.dateRangeStart,
        dateRangeEnd: report.dateRangeEnd,
        shareToken: shareState.shareToken,
        shareState,
        model: report.model,
        hasEditedAnalysis: edited,
        ...(!summaryOnly && { analysis: edited ? report.editedAnalysis : report.analysis, reportData: report.reportData }),
        snapshotMeta: getSnapshotMetaForReport(report),
        staleness: await getReportStaleness(report, baselines),
        createdAt: report.createdAt,
        updatedAt: report.updatedAt,
    };
}

router.get('/report/:id', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const reportId = parseReportIdParam(req.params.id);
        if (reportId === null) {
            return res.status(400).json({ error: '报告编号无效' });
        }
        const report = await AnalyticsReport.findByPk(reportId, { include: accountInclude });
        if (!report || (req.query.accountId !== undefined && Number(req.query.accountId) !== report.accountId)) {
            return res.status(404).json({ error: '报告不存在' });
        }
        assertMailAccountOperational(report.account);
        await assertAnalyticsAccountAccess(req.user, report.accountId, { account: report.account });
        const canManage = hasPermission(req.user, PERMISSIONS.ANALYTICS_MANAGE);
        res.json(await reportDetails(report, undefined, false, { canManage }));
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Get report error:', error);
        res.status(500).json({ error: '获取报告失败' });
    }
});

router.get('/reports', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { accountId, summaryOnly, limit = '20', offset = '0' } = req.query;
        const paged = summaryOnly === '1' || req.query.limit !== undefined || req.query.offset !== undefined;
        if (!Number.isSafeInteger(Number(accountId)) || Number(accountId) < 1) {
            return res.status(400).json({ error: 'accountId is required' });
        }
        if (![limit, offset].every(value => typeof value === 'string' && /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value)))
            || Number(limit) < 1) {
            return res.status(400).json({ error: '分页参数无效' });
        }
        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });

        const pageSize = paged ? Math.min(50, Number(limit)) : 50;
        const attributes = [
            'id', 'accountId', 'dateRangeStart', 'dateRangeEnd',
            'shareToken', 'shareExpiresAt', 'shareCreatedAt', 'shareRevokedAt',
            'model', 'snapshotMeta', 'createdAt', 'updatedAt',
        ];
        if (paged) {
            attributes.push([sequelize.literal(`COALESCE("editedAnalysis" ~ '[^[:space:]]', false)`), 'hasEditedAnalysis']);
        } else {
            attributes.push('analysis', 'editedAnalysis');
        }
        const options = {
            where: { accountId: Number(account.id) }, attributes, include: accountInclude,
            order: [['createdAt', 'DESC'], ['id', 'DESC']], limit: pageSize, offset: Number(offset),
        };
        const { rows, count } = paged
            ? await AnalyticsReport.findAndCountAll(options)
            : { rows: await AnalyticsReport.findAll(options) };
        const baselines = new Map();
        const canManage = hasPermission(req.user, PERMISSIONS.ANALYTICS_MANAGE);
        const items = await Promise.all(rows.map(report => reportDetails(report, baselines, paged, { canManage })));
        if (!paged) return res.json(items);
        res.json({ items, total: count, limit: pageSize, offset: Number(offset), hasMore: Number(offset) + items.length < count });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Get reports list error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '获取报告列表失败' });
    }
});

/**
 * DELETE /api/analytics/report/:id
 * 删除报告
 */
router.delete('/report/:id', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), async (req, res) => {
    try {
        const reportId = parseReportIdParam(req.params.id);
        if (reportId === null) {
            return res.status(400).json({ error: '报告编号无效' });
        }

        const expectedUpdatedAt = req.query?.expectedUpdatedAt ?? req.body?.expectedUpdatedAt;
        if (!validVersion(expectedUpdatedAt)) {
            return res.status(400).json({ error: '报告版本无效' });
        }
        const result = await changeReport(reportId, expectedUpdatedAt, req.user, async (report, transaction) => {
            await report.destroy({ transaction });
            return { success: true, message: '报告已删除' };
        });
        if (!result) return res.status(404).json({ error: '报告不存在' });
        res.status(result.code ? 409 : 200).json(result);

    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Delete report error:', error);
        res.status(500).json({ error: '删除报告失败' });
    }
});

module.exports = router;
