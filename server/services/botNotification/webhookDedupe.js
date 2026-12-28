'use strict';

const crypto = require('crypto');
const { Op } = require('sequelize');

function fingerprintLockKeys(fingerprint) {
    const digest = crypto.createHash('sha256').update(`bot-webhook-fp:${String(fingerprint || '')}`).digest();
    return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

async function acquireWebhookFingerprintLock({ sequelize, transaction, fingerprint }) {
    if (!fingerprint || !sequelize || !transaction) return;
    if (typeof sequelize.getDialect === 'function' && sequelize.getDialect() !== 'postgres') return;
    if (typeof sequelize.query !== 'function') return;
    const [nsKey, itemKey] = fingerprintLockKeys(fingerprint);
    await sequelize.query('SELECT pg_advisory_xact_lock(:nsKey, :itemKey)', {
        replacements: { nsKey, itemKey },
        transaction,
    });
}

async function assertWebhookFingerprintUnique({
    models,
    sequelize,
    transaction,
    fingerprint,
    excludeMailRobotId = null,
    duplicateErrorFactory,
}) {
    if (!fingerprint) return;
    await acquireWebhookFingerprintLock({ sequelize, transaction, fingerprint });

    if (models.BotNotificationRobot?.findOne) {
        const existingMail = await models.BotNotificationRobot.findOne({
            where: {
                webhookFingerprint: fingerprint,
                deletedAt: null,
                ...(excludeMailRobotId == null ? {} : { id: { [Op.ne]: excludeMailRobotId } }),
            },
            transaction,
        });
        if (existingMail) throw duplicateErrorFactory();
    }
}

module.exports = {
    assertWebhookFingerprintUnique,
    fingerprintLockKeys,
};
