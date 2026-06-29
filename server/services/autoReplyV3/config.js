function readBooleanEnv(name, defaultValue) {
    const value = process.env[name];
    if (value === undefined || value === '') return defaultValue;
    return value === 'true';
}

function isV3Enabled() {
    return readBooleanEnv('AUTO_REPLY_V3_ENABLED', false);
}

function isV3DraftOnly() {
    return readBooleanEnv('AUTO_REPLY_V3_DRAFT_ONLY', true);
}

function isV3Killed() {
    return readBooleanEnv('AUTO_REPLY_V3_KILL_SWITCH', false);
}

function isLegacyAutoDraftEnabled() {
    return false;
}

function isLegacyV2Enabled() {
    return false;
}

function isLegacyManualRunEnabled() {
    return false;
}

module.exports = {
    isV3Enabled,
    isV3DraftOnly,
    isV3Killed,
    isLegacyAutoDraftEnabled,
    isLegacyV2Enabled,
    isLegacyManualRunEnabled,
    _internal: {
        readBooleanEnv,
    },
};
