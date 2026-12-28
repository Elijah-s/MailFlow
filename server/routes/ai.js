const express = require('express');
const router = express.Router();

const { configureTranslationProvider } = require('../services/translationService');
const {
    buildSmartPolishSystemPrompt,
    resolveCustomerGreetingName,
    translateWithOpenAICompatible,
    resolveBaseUrl,
    buildChatCompletionsEndpoint,
    extractTextFromResponse,
} = require('../services/smartPolishService');
const { getTeamNameFromEmail } = require('../services/mailAccountPresentationService');

const configRoutes = require('./ai/config');
const translationRoutes = require('./ai/translation');
const polishRoutes = require('./ai/polish');
const chatRoutes = require('./ai/chat');
const otherRoutes = require('./ai/other');
const {
    fetchWithTimeout,
} = require('./ai/shared');
const {
    getAiConfig,
    withStoredCustomPrompts,
    mergeStoredConfig,
    normalizeConfig,
} = configRoutes;
const {
    buildTranslationCacheKey,
    hasTranslationErrorSegments,
    tryRepairTranslationJson,
    translateStructureWithOpenAICompatible,
    translateByParagraphsWithOpenAICompatible,
} = translationRoutes;

router.use(configRoutes);
router.use(translationRoutes);
router.use(polishRoutes);
router.use(chatRoutes);
router.use(otherRoutes);

configureTranslationProvider({
    getAiConfig,
    translateWithOpenAICompatible,
    translateStructureWithOpenAICompatible,
    translateByParagraphsWithOpenAICompatible,
    resolveBaseUrl,
});

module.exports = router;

// Expose selected internals for tests and legacy callers.
module.exports.getAiConfig = getAiConfig;
module.exports.translateWithOpenAICompatible = translateWithOpenAICompatible;
module.exports.translateStructureWithOpenAICompatible = translateStructureWithOpenAICompatible;
module.exports.translateByParagraphsWithOpenAICompatible = translateByParagraphsWithOpenAICompatible;
module.exports.resolveBaseUrl = resolveBaseUrl;
module.exports.buildChatCompletionsEndpoint = buildChatCompletionsEndpoint;
module.exports.extractTextFromResponse = extractTextFromResponse;
module.exports.fetchWithTimeout = fetchWithTimeout;
module.exports.getTeamNameFromEmail = getTeamNameFromEmail;
module.exports._internal = {
    withStoredCustomPrompts,
    mergeStoredConfig,
    buildSmartPolishSystemPrompt,
    buildTranslationCacheKey,
    hasTranslationErrorSegments,
    tryRepairTranslationJson,
    normalizeConfig,
    resolveCustomerGreetingName,
};
