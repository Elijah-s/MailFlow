const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');
const configService = require('../services/botNotification/configService');
const robotService = require('../services/botNotification/robotService');
const deliveryQueryService = require('../services/botNotification/deliveryQueryService');
const defaultTestService = require('../services/botNotification/testService');

const router = express.Router();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SERVER_OWNED_BODY_FIELDS = new Set(['userId', 'requestId', 'lockTimeoutMs']);
let serviceOverrides = {};

function activeServices() {
    return {
        configService: serviceOverrides.configService || configService,
        robotService: serviceOverrides.robotService || robotService,
        deliveryQueryService: serviceOverrides.deliveryQueryService || deliveryQueryService,
        testService: serviceOverrides.testService || defaultTestService,
    };
}

function codedError(code, status = 400) {
    const error = new Error(code);
    error.code = code;
    error.status = status;
    return error;
}

function asyncRoute(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (error) {
            const mapped = mapBotNotificationError(error);
            if (!mapped) return next(error);
            return res.status(mapped.status).json({
                error: mapped.message,
                code: mapped.code,
                requestId: req.id || null,
            });
        }
    };
}

function mapBotNotificationError(error) {
    const code = error?.code || error?.message;
    if (!code) return null;
    const contracts = {
        BOT_NOTIFICATION_ENABLED_REQUIRED: [400, '启用状态不能为空'],
        BOT_NOTIFICATION_INVALID_WEBHOOK: [400, 'Webhook 地址格式不正确'],
        BOT_NOTIFICATION_CREDENTIAL_EMPTY: [400, 'Webhook 地址不能为空'],
        BOT_NOTIFICATION_NOT_CONFIGURED: [400, '请先保存合法的 Webhook 地址'],
        BOT_NOTIFICATION_CONFIG_INVALID: [400, '机器人通知配置格式不正确'],
        BOT_NOTIFICATION_CONFIG_VERSION_REQUIRED: [400, '配置版本不能为空，请重新加载后再保存'],
        BOT_NOTIFICATION_CONFIG_VERSION_INVALID: [400, '配置版本格式不正确，请重新加载后再保存'],
        BOT_NOTIFICATION_CONFIG_CONFLICT: [409, '配置已被其他管理员更新，请重新加载后再保存'],
        BOT_NOTIFICATION_TEMPLATE_KIND_INVALID: [400, '消息模板类型不正确'],
        BOT_NOTIFICATION_TEMPLATE_REQUIRED: [400, '消息模板不能为空'],
        BOT_NOTIFICATION_TEMPLATE_TOO_LONG: [400, '消息模板过长'],
        BOT_NOTIFICATION_TEMPLATE_UNKNOWN_VARIABLE: [400, '消息模板包含不支持的变量'],
        BOT_NOTIFICATION_TEMPLATE_MALFORMED: [400, '消息模板格式不正确'],
        BOT_NOTIFICATION_TEMPLATE_REQUIRED_VARIABLE: [400, '消息模板缺少必填变量'],
        BOT_NOTIFICATION_RENDER_TOO_LONG: [400, '消息渲染结果过长'],
        BOT_NOTIFICATION_ANALYSIS_THRESHOLD_INVALID: [400, 'AI 分析阈值必须是 1 到 10000 的整数'],
        BOT_NOTIFICATION_ANALYSIS_MODEL_REQUIRED: [400, '启用 AI 分析前请选择主模型'],
        BOT_NOTIFICATION_ANALYSIS_MODEL_INVALID: [400, '所选主模型不可用，请重新选择'],
        BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID: [400, '备用模型配置不正确或不可用'],
        BOT_NOTIFICATION_TEST_MESSAGE_TYPE_INVALID: [400, '测试消息类型不正确'],
        BOT_NOTIFICATION_TEST_REQUEST_INVALID: [400, '测试请求ID格式不正确'],
        BOT_NOTIFICATION_TEST_COOLDOWN: [429, '测试消息发送过于频繁，请稍后再试'],
        BOT_NOTIFICATION_SENDER_BUSY: [409, '机器人通知发送通道繁忙，请稍后重试'],
        BOT_NOTIFICATION_ANALYSIS_SENDER_BUSY: [409, 'AI 分析通知发送通道繁忙，请稍后重试'],
        BOT_NOTIFICATION_UPGRADE_REQUIRED: [409, '机器人通知已升级为多机器人配置，请刷新页面后使用新版接口'],
        BOT_NOTIFICATION_PERMISSION_NOT_ACTIVATED: [409, '机器人通知权限尚未完成数据库激活'],
        BOT_NOTIFICATION_CONFIG_MISSING: [503, '机器人通知配置不可用'],
        BOT_NOTIFICATION_AUDIT_UNAVAILABLE: [503, '机器人通知审计不可用'],
        BOT_NOTIFICATION_DB_CLOCK_UNAVAILABLE: [503, '机器人通知数据库时钟不可用'],
        BOT_NOTIFICATION_LOCK_POOL_MISSING: [503, '机器人通知锁池不可用'],
        BOT_NOTIFICATION_SECRET_DECRYPT_FAILED: [503, '机器人通知凭据不可用，请重新保存配置'],
        BOT_NOTIFICATION_PROVIDER_REJECTED: [502, '机器人服务拒绝了请求'],
        BOT_NOTIFICATION_PROVIDER_UNAVAILABLE: [502, '机器人服务暂时不可用'],
        ROBOT_NOT_FOUND: [404, '机器人不存在或已删除'],
        ROBOT_CONFIG_CONFLICT: [409, '机器人配置已被其他管理员更新，请重新加载后再保存'],
        ROBOT_WEBHOOK_DUPLICATE: [409, '该 Webhook 已被其他机器人使用'],
        ROBOT_BUSY: [409, '该机器人正在发送或修改中，请稍后重试'],
        ROBOT_DISABLED_BY_GLOBAL: [409, '机器人通知总开关已关闭'],
        ROBOT_SCOPE_INVALID: [400, '机器人接收范围不正确'],
        ROBOT_IDEMPOTENCY_KEY_REQUIRED: [400, '创建机器人需要有效的 Idempotency-Key'],
        ROBOT_IDEMPOTENCY_CONFLICT: [409, '相同 Idempotency-Key 对应的创建内容不一致'],
        BOT_NOTIFICATION_DELIVERY_QUERY_INVALID: [400, '投递记录查询条件不正确'],
        BOT_NOTIFICATION_DATA_INTEGRITY_INVALID: [500, '机器人通知数据快照不完整，请联系管理员'],
    };
    const contract = contracts[code];
    if (!contract) return null;
    return { status: contract[0], code, message: contract[1] };
}

function requireCreateIdempotencyKey(req) {
    const value = req.get('Idempotency-Key');
    if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
        throw codedError('ROBOT_IDEMPOTENCY_KEY_REQUIRED');
    }
    return value.trim().toLowerCase();
}

function clientPayloadWithoutServerFields(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return body || {};
    return Object.fromEntries(
        Object.entries(body).filter(([key]) => !SERVER_OWNED_BODY_FIELDS.has(key)),
    );
}

function upgradeRequired(_req, _res) {
    throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
}

router.get(
    '/config',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(upgradeRequired)
);

router.put(
    '/config',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(upgradeRequired)
);

router.get(
    '/settings',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (_req, res) => {
        res.json(await activeServices().configService.getSettings());
    })
);

router.put(
    '/settings',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().configService.updateSettings({
            clientPayload: clientPayloadWithoutServerFields(req.body),
            userId: req.user.id,
            requestId: req.id || null,
        }));
    })
);

router.get(
    '/robots',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().robotService.listRobots(req.query || {}));
    })
);

router.post(
    '/robots',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        const result = await activeServices().robotService.createRobot({
            idempotencyKey: requireCreateIdempotencyKey(req),
            payload: clientPayloadWithoutServerFields(req.body),
            userId: req.user.id,
            requestId: req.id || null,
        });
        res.status(result.replayed ? 200 : 201).json(result.robot);
    })
);

router.get(
    '/robots/:id',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().robotService.getRobot(req.params.id));
    })
);

router.put(
    '/robots/:id',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().robotService.updateRobot(req.params.id, {
            payload: clientPayloadWithoutServerFields(req.body),
            userId: req.user.id,
            requestId: req.id || null,
        }));
    })
);

router.delete(
    '/robots/:id',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().robotService.deleteRobot(req.params.id, {
            expectedConfigVersion: req.body?.expectedConfigVersion,
            userId: req.user.id,
            requestId: req.id || null,
        }));
    })
);

router.post(
    '/robots/:id/test',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().testService.sendTestNotification({
            robotId: req.params.id,
            expectedConfigVersion: req.body?.expectedConfigVersion,
            messageType: req.body?.messageType,
            requestId: req.body?.requestId,
            userId: req.user.id,
        }));
    })
);

router.get(
    '/robots/:id/tests/:requestId',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().testService.getTest(req.params.id, req.params.requestId));
    })
);

router.post(
    '/preview',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(configService.previewNotification({
            kind: req.body?.kind,
            template: req.body?.template,
        }));
    })
);

router.post(
    '/test',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(upgradeRequired)
);

router.get(
    '/business-lines',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (_req, res) => {
        res.json(await activeServices().robotService.listBusinessLines());
    })
);

router.get(
    '/deliveries',
    authMiddleware,
    requirePermission(PERMISSIONS.NOTIFICATION_MANAGE),
    asyncRoute(async (req, res) => {
        res.json(await activeServices().deliveryQueryService.listDeliveries(req.query || {}));
    })
);

router._setServiceOverridesForTests = (nextOverrides = {}) => {
    serviceOverrides = { ...nextOverrides };
};

module.exports = router;
