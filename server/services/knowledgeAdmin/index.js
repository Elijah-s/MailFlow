'use strict';

const { createDraftService } = require('./draftService');
const { createPublishService } = require('./publishService');

let services;
function getKnowledgeAdminServices() {
    if (!services) {
        const drafts = createDraftService({ getAiConfig: () => require('../aiConfigStore').getAiConfig() });
        services = { drafts, publisher: createPublishService({ drafts }) };
    }
    return services;
}

module.exports = { getKnowledgeAdminServices };
