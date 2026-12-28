'use strict';

const DELAY_MS = 10 * 60 * 1000;
const POLL_MS = 15 * 1000;
const STALE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3; // Initial attempt plus two retries.
const ACTIVE_STATUSES = ['pending', 'running', 'ready'];
// Own AI 控制中心 slot, deliberately without fallback to 知识库 AI / 智能润色 (owner decision 2026-10-14).
const AI_ASSIGNMENT = Object.freeze({ key: 'replySuggestion', fallbackFeatureKeys: [], allowActiveFallback: false,
    missingMessage: '未配置 AI 建议回复模型，请在 AI 控制中心设置' });
// Simple steps (issue extraction, classification, shadow translation); an empty slot uses the main suggestion slot.
const LIGHT_ASSIGNMENT = Object.freeze({ key: 'replySuggestionLight', fallbackFeatureKeys: ['replySuggestion'],
    allowActiveFallback: false, missingMessage: AI_ASSIGNMENT.missingMessage });

function modelConfigured(aiConfig) {
    const providerId = aiConfig?.featureAssignment?.replySuggestion?.providerId;
    return Boolean(providerId && (aiConfig.providers || []).some(provider => provider.id === providerId));
}

function isEnabled(env = process.env) {
    return env.KNOWLEDGE_ENABLED === 'true' && env.AI_REPLY_SUGGESTIONS_ENABLED === 'true';
}

function isAutoEnqueueEnabled(env = process.env) {
    return isEnabled(env) && env.AI_REPLY_SUGGESTIONS_AUTO_ENQUEUE === 'true';
}

function isShadowJudgeEnabled(env = process.env) {
    return isEnabled(env) && env.AI_REPLY_SUGGESTIONS_SHADOW_JUDGE_ENABLED === 'true';
}

function isSimilarCasesEnabled(env = process.env) {
    return env.AI_REPLY_SUGGESTIONS_SIMILAR_CASES_ENABLED === 'true';
}

module.exports = { isEnabled, isAutoEnqueueEnabled, isShadowJudgeEnabled, isSimilarCasesEnabled, modelConfigured, AI_ASSIGNMENT, LIGHT_ASSIGNMENT, DELAY_MS, POLL_MS, STALE_MS, MAX_ATTEMPTS, ACTIVE_STATUSES };
