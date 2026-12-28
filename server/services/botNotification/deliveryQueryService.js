const { Op } = require('sequelize');
const defaultModels = require('../../models');
const { sanitizeConfigInfo } = require('./configService');
const { codedError, parseRobotId } = require('./robotContract');

const DEFAULT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DELIVERY_STATUSES = new Set([
    'waiting_analysis',
    'queued',
    'sending',
    'retrying_delivery',
    'sent',
    'failed',
    'cancelled',
    'unknown',
]);
const MESSAGE_TYPES = new Set(['base', 'analysis']);

function toIso(value) {
    return value ? new Date(value).toISOString() : null;
}

function idString(value) {
    return value == null ? null : String(value);
}

function dataIntegrityError(field) {
    const error = codedError('BOT_NOTIFICATION_DATA_INTEGRITY_INVALID', 500);
    error.field = field;
    return error;
}

function readField(row, field) {
    if (!row) return undefined;
    if (Object.prototype.hasOwnProperty.call(row, field)) return row[field];
    if (typeof row.get === 'function') return row.get(field);
    return row[field];
}

function requiredIdString(value, field) {
    if (value == null || String(value) === '') throw dataIntegrityError(field);
    return String(value);
}

function requiredString(value, field) {
    if (typeof value !== 'string' || value.length === 0) throw dataIntegrityError(field);
    return value;
}

function requiredInteger(value, field, { min = 0 } = {}) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min) throw dataIntegrityError(field);
    return number;
}

function nullableInteger(value, field) {
    if (value == null) return null;
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw dataIntegrityError(field);
    return number;
}

function requiredIso(value, field) {
    if (value == null) throw dataIntegrityError(field);
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw dataIntegrityError(field);
    return date.toISOString();
}

function deliveryBatch(row) {
    return readField(row, 'batch') || readField(row, 'BotNotificationBatch') || null;
}

function deliveryValue(row, batch, field) {
    const direct = readField(row, field);
    if (direct != null) return direct;
    return readField(batch, field);
}

function parsePositiveInt(value, code = 'BOT_NOTIFICATION_DELIVERY_QUERY_INVALID') {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
        const parsed = Number(value);
        if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
    throw codedError(code);
}

function parseLimit(value) {
    if (value == null || value === '') return DEFAULT_LIMIT;
    return Math.min(parsePositiveInt(value), MAX_LIMIT);
}

function parseDate(value, fallback) {
    if (value == null || value === '') return fallback;
    if (typeof value !== 'string') throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
        throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
    }
    return date;
}

function encodeCursor(row) {
    if (!row) return null;
    return Buffer.from(JSON.stringify({
        createdAt: toIso(row.createdAt),
        id: idString(row.id),
    })).toString('base64url');
}

function decodeCursor(value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || value.length > 300) throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
    let parsed;
    try {
        parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    } catch {
        throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
    }
    const createdAt = parseDate(parsed.createdAt, null);
    const id = parseRobotId(String(parsed.id));
    return { createdAt, id };
}

function dateWindow(params, now) {
    const current = now();
    const fallbackTo = current;
    const fallbackFrom = new Date(current.getTime() - DEFAULT_LOOKBACK_MS);
    const from = parseDate(params.from, fallbackFrom);
    const to = parseDate(params.to, fallbackTo);
    if (to.getTime() <= from.getTime() || to.getTime() - from.getTime() > MAX_RANGE_MS) {
        throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
    }
    return { from, to };
}

function serializeAnalysis(job) {
    if (!job) return null;
    return {
        id: idString(job.id),
        status: job.status || null,
        progressPhase: job.progressPhase || null,
        nextWorkIndex: Number.isSafeInteger(Number(job.nextWorkIndex)) ? Number(job.nextWorkIndex) : null,
        sourceEmailCount: Number.isSafeInteger(Number(job.sourceEmailCount)) ? Number(job.sourceEmailCount) : null,
        analyzedEmailCount: Number.isSafeInteger(Number(job.analyzedEmailCount)) ? Number(job.analyzedEmailCount) : null,
        modelUsed: job.modelUsed || null,
        providerUsed: job.providerUsed || null,
        progressUpdatedAt: toIso(job.progressUpdatedAt),
        lastErrorCode: job.lastErrorCode || null,
    };
}

function serializeDelivery(row) {
    const analysisJob = row.analysisJob || row.analysis || row.BotNotificationAnalysisJob || null;
    const batch = deliveryBatch(row);
    return {
        id: requiredIdString(readField(row, 'id'), 'delivery.id'),
        batchId: requiredIdString(readField(row, 'batchId'), 'delivery.batchId'),
        robotId: requiredIdString(readField(row, 'robotId'), 'delivery.robotId'),
        robotName: requiredString(readField(row, 'robotName'), 'delivery.robotName'),
        groupNote: readField(row, 'groupNote') || null,
        accountId: requiredInteger(deliveryValue(row, batch, 'accountId'), 'delivery.accountId', { min: 1 }),
        businessLine: requiredString(deliveryValue(row, batch, 'businessLine'), 'delivery.businessLine'),
        windowStartedAt: requiredIso(deliveryValue(row, batch, 'windowStartedAt'), 'delivery.windowStartedAt'),
        windowClosedAt: requiredIso(deliveryValue(row, batch, 'windowClosedAt'), 'delivery.windowClosedAt'),
        messageType: requiredString(readField(row, 'messageType'), 'delivery.messageType'),
        status: requiredString(readField(row, 'status'), 'delivery.status'),
        attempts: requiredInteger(readField(row, 'attempts'), 'delivery.attempts'),
        maxAttempts: requiredInteger(readField(row, 'maxAttempts'), 'delivery.maxAttempts', { min: 1 }),
        nextRunAt: toIso(row.nextRunAt),
        createdAt: requiredIso(readField(row, 'createdAt'), 'delivery.createdAt'),
        updatedAt: requiredIso(readField(row, 'updatedAt'), 'delivery.updatedAt'),
        sentAt: toIso(row.sentAt),
        lastHttpStatus: nullableInteger(readField(row, 'lastHttpStatus'), 'delivery.lastHttpStatus'),
        lastProviderCode: nullableInteger(readField(row, 'lastProviderCode'), 'delivery.lastProviderCode'),
        lastErrorCode: row.lastErrorCode || null,
        lastProviderInfo: row.lastProviderInfo == null ? null : sanitizeConfigInfo(row.lastProviderInfo),
        analysis: serializeAnalysis(analysisJob),
    };
}

function buildWhere(params, now) {
    const deliveryWhere = {};
    const batchWhere = {};
    if (params.robotId != null && params.robotId !== '') deliveryWhere.robotId = parseRobotId(String(params.robotId));
    if (params.accountId != null && params.accountId !== '') batchWhere.accountId = parsePositiveInt(params.accountId);
    if (params.type != null && params.type !== '') {
        if (!MESSAGE_TYPES.has(params.type)) throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
        deliveryWhere.messageType = params.type;
    }
    if (params.status != null && params.status !== '') {
        if (!DELIVERY_STATUSES.has(params.status)) throw codedError('BOT_NOTIFICATION_DELIVERY_QUERY_INVALID');
        deliveryWhere.status = params.status;
    }
    const { from, to } = dateWindow(params, now);
    batchWhere.windowStartedAt = { [Op.gte]: from, [Op.lt]: to };

    const cursor = decodeCursor(params.cursor);
    if (cursor) {
        deliveryWhere[Op.or] = [
            { createdAt: { [Op.lt]: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { [Op.lt]: cursor.id } },
        ];
    }
    return { deliveryWhere, batchWhere };
}

function buildDeliveryInclude(models, { batchWhere } = {}) {
    if (!models.BotNotificationBatch) throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    const include = [{
        model: models.BotNotificationBatch,
        as: 'batch',
        attributes: ['accountId', 'businessLine', 'windowStartedAt', 'windowClosedAt'],
        required: true,
        ...(batchWhere ? { where: batchWhere } : {}),
    }];
    if (models.BotNotificationAnalysisJob) {
        include.push({ model: models.BotNotificationAnalysisJob, as: 'analysisJob', required: false });
    }
    return include;
}

async function listDeliveries(params = {}, deps = {}) {
    const { models = defaultModels, now = () => new Date() } = deps;
    const limit = parseLimit(params.limit);
    const { deliveryWhere, batchWhere } = buildWhere(params, now);
    if (!models.BotNotificationDelivery?.findAll || !models.BotNotificationDelivery?.count) {
        throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    }
    const include = buildDeliveryInclude(models, { batchWhere });
    const [rows, total] = await Promise.all([
        models.BotNotificationDelivery.findAll({
            where: deliveryWhere,
            include,
            order: [['createdAt', 'DESC'], ['id', 'DESC']],
            limit: limit + 1,
        }),
        models.BotNotificationDelivery.count({ where: deliveryWhere, include }),
    ]);
    const pageRows = rows.slice(0, limit);
    return {
        items: pageRows.map(serializeDelivery),
        nextCursor: rows.length > limit ? encodeCursor(pageRows.at(-1)) : null,
        total,
    };
}

module.exports = {
    listDeliveries,
    serializeDelivery,
    _internal: {
        buildDeliveryInclude,
        buildWhere,
        decodeCursor,
        encodeCursor,
    },
};
