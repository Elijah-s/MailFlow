const {
    CONFIG_FILES,
    readJsonConfig,
    updateJsonConfig,
} = require('./runtimeConfigRepository');

const DEFAULT_ANNOUNCEMENT = { enabled: false, title: '', sections: [], updatedAt: null };

function normalizeAnnouncement(data) {
    const incoming = data && typeof data === 'object' ? data : {};
    return {
        enabled: incoming.enabled === true,
        title: typeof incoming.title === 'string' ? incoming.title : '',
        popupRule: incoming.popupRule || undefined,
        startDate: incoming.startDate || undefined,
        endDate: incoming.endDate || undefined,
        sections: Array.isArray(incoming.sections) ? incoming.sections : [],
        updatedAt: incoming.updatedAt || null,
    };
}

function loadAnnouncement() {
    return readJsonConfig(CONFIG_FILES.announcement, {
        defaultValue: DEFAULT_ANNOUNCEMENT,
        normalize: normalizeAnnouncement,
    }).value;
}

function saveAnnouncement(data) {
    return updateJsonConfig(CONFIG_FILES.announcement, () => ({
        ...data,
        updatedAt: new Date().toISOString(),
    }), {
        defaultValue: DEFAULT_ANNOUNCEMENT,
        normalize: normalizeAnnouncement,
    }).value;
}

module.exports = {
    DEFAULT_ANNOUNCEMENT,
    normalizeAnnouncement,
    loadAnnouncement,
    saveAnnouncement,
};
