function createWorkflowError(message, code, status = 400) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    return error;
}

function normalizeStatus(value) {
    return String(value || '').trim().toLowerCase();
}

function requireActor(actorId) {
    if (actorId === undefined || actorId === null || actorId === '') {
        throw createWorkflowError('actorId is required for AutoReply v3 publish workflow', 'ACTOR_REQUIRED');
    }
}

async function updateRecord(record, values, options = {}) {
    if (!record || typeof record.update !== 'function') {
        throw createWorkflowError('record.update is required', 'INVALID_RECORD');
    }
    return record.update(values, options.transaction ? { transaction: options.transaction } : undefined);
}

function resolveSequelize(...records) {
    for (const record of records) {
        const sequelize = record?.sequelize || record?.constructor?.sequelize;
        if (sequelize && typeof sequelize.transaction === 'function') return sequelize;
    }
    return null;
}

async function approveVersion(version, options = {}) {
    requireActor(options.actorId);
    if (normalizeStatus(version?.status) !== 'draft') {
        throw createWorkflowError('Only draft versions can be approved', 'INVALID_APPROVE_STATUS');
    }

    const approvedAt = options.now || new Date();
    return updateRecord(version, {
        status: 'approved',
        approvedBy: options.actorId,
        approvedAt,
    }, options);
}

async function publishVersion(version, parent = null, options = {}) {
    requireActor(options.actorId);
    if (normalizeStatus(version?.status) !== 'approved') {
        throw createWorkflowError('Only approved versions can be published', 'INVALID_PUBLISH_STATUS');
    }

    if (parent && !options.transaction) {
        const sequelize = options.sequelize || resolveSequelize(version, parent);
        if (!sequelize || typeof sequelize.transaction !== 'function') {
            throw createWorkflowError('transaction is required when publishing a version with a parent record', 'PUBLISH_TRANSACTION_REQUIRED');
        }

        return sequelize.transaction(transaction => publishVersion(version, parent, {
            ...options,
            transaction,
        }));
    }

    const publishedAt = options.now || new Date();
    const publishedVersion = await updateRecord(version, {
        status: 'published',
        publishedBy: options.actorId,
        publishedAt,
    }, options);

    if (parent) {
        await updateRecord(parent, {
            status: 'published',
            currentVersionId: version.id,
        }, options);
    }

    return publishedVersion;
}

function buildRollbackPayload(sourceVersion, options = {}) {
    if (!sourceVersion?.id) {
        throw createWorkflowError('sourceVersion.id is required for rollback payload', 'INVALID_ROLLBACK_SOURCE');
    }

    return {
        rollbackFromVersionId: sourceVersion.id,
        metadata: {
            ...(options.metadata || {}),
            rollbackReason: options.reason || null,
            rollbackRequestedBy: options.actorId || null,
            rollbackRequestedAt: (options.now || new Date()).toISOString(),
        },
    };
}

module.exports = {
    approveVersion,
    buildRollbackPayload,
    publishVersion,
    _internal: {
        createWorkflowError,
        normalizeStatus,
        requireActor,
        resolveSequelize,
    },
};
