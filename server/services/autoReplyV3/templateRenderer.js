function normalizeVariables(variables = []) {
    if (!Array.isArray(variables)) return [];
    return variables
        .map(item => {
            if (typeof item === 'string') return { name: item, required: true };
            return {
                name: String(item?.name || '').trim(),
                required: item?.required !== false,
            };
        })
        .filter(item => item.name);
}

function extractPlaceholders(text) {
    const placeholders = new Set();
    const source = String(text || '');
    const pattern = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
    let match = pattern.exec(source);
    while (match) {
        placeholders.add(match[1]);
        match = pattern.exec(source);
    }
    return [...placeholders];
}

function hasValue(value) {
    return value !== undefined && value !== null;
}

function assertRequiredVariables(templateVersion, variables) {
    const declared = normalizeVariables(templateVersion.variables);
    const placeholderNames = [
        ...extractPlaceholders(templateVersion.subject),
        ...extractPlaceholders(templateVersion.body),
        ...extractPlaceholders(templateVersion.bodyZh),
    ];
    const requiredNames = new Set([
        ...declared.filter(item => item.required).map(item => item.name),
        ...placeholderNames,
    ]);
    const missing = [...requiredNames].filter(name => !hasValue(variables[name]));
    if (missing.length > 0) {
        const error = new Error(`Missing template variables: ${missing.join(', ')}`);
        error.code = 'MISSING_TEMPLATE_VARIABLES';
        error.missingVariables = missing;
        throw error;
    }
}

function renderText(text, variables) {
    if (!text) return text || null;
    return String(text).replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, name) => {
        if (!hasValue(variables[name])) return match;
        return String(variables[name]);
    });
}

function renderTemplateVersion(templateVersion, variables = {}) {
    if (!templateVersion || !templateVersion.body) {
        const error = new Error('Published template version body is required');
        error.code = 'TEMPLATE_BODY_REQUIRED';
        throw error;
    }

    assertRequiredVariables(templateVersion, variables);

    return {
        templateVersionId: templateVersion.id || null,
        templateKey: templateVersion.template?.key || null,
        language: templateVersion.language || 'en',
        subject: renderText(templateVersion.subject, variables),
        body: renderText(templateVersion.body, variables),
        bodyZh: renderText(templateVersion.bodyZh, variables),
        variables,
    };
}

function findTemplateVersionById(templateVersions = [], id) {
    if (id === undefined || id === null) return null;
    return templateVersions.find(item => Number(item?.id) === Number(id)) || null;
}

function findTemplateVersionByKey(templateVersions = [], key) {
    const normalizedKey = String(key || '').trim();
    if (!normalizedKey) return null;
    return templateVersions.find(item => String(item?.template?.key || '').trim() === normalizedKey) || null;
}

module.exports = {
    findTemplateVersionById,
    findTemplateVersionByKey,
    renderTemplateVersion,
    _internal: {
        assertRequiredVariables,
        extractPlaceholders,
        normalizeVariables,
        renderText,
    },
};
