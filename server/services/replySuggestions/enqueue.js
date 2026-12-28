'use strict';

const { Op } = require('sequelize');
const { isEnabled, ACTIVE_STATUSES } = require('./config');
const { customerKey, eligibleEmail, pendingValues, withCustomerLock } = require('./repeatedContact');

function createEnqueue({ models = require('../../models'), enabled = isEnabled, now = () => new Date(),
    onEnqueued = () => require('./worker').triggerSoon() } = {}) {
    return async function enqueueForEmail(email, { regenerate = false, manual = false } = {}) {
        if (!enabled() || !eligibleEmail(email)) return null;
        const key = customerKey(email.from);
        if (!key) return null;
        const immediate = Boolean(manual || regenerate);
        const created = await withCustomerLock(models, email.accountId, key, async (transaction, account) => {
            if (!account || account.removedAt || !account.isActive) return null;
            const settings = await models.ReplySuggestionSettings.findByPk(email.accountId, { transaction });
            if (!settings?.suggestionsEnabled) return null;
            const existing = await models.ReplySuggestion.findOne({ where: { emailId: email.id,
                ...(regenerate ? { status: { [Op.in]: ACTIVE_STATUSES } } : {}) },
            order: [['createdAt', 'DESC'], ['id', 'DESC']], transaction });
            if (existing && !regenerate) return existing;
            if (existing) await existing.update({ generationCheckpoint:null, status: 'superseded' }, { transaction });
            // Cross-email superseding waits for duplicate detection after the spam delay.
            return models.ReplySuggestion.create(pendingValues(email, now(), { immediate }), { transaction });
        });
        if (created && immediate) onEnqueued();
        return created;
    };
}

module.exports = { createEnqueue, enqueueForEmail: (...args) => createEnqueue()(...args) };
