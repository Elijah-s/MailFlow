/**
 * Analytics Routes - 数据分析模块
 * 
 * API Endpoints:
 * - GET /api/analytics/weekly-report - 获取周报数据
 * - POST /api/analytics/generate-analysis - AI 生成分析报告
 * - GET /api/analytics/export - 导出报表 (Excel/PDF)
 */

const express = require('express');
const router = express.Router();

const weeklyReportRoutes = require('./analytics/weeklyReport');
const promptRoutes = require('./analytics/prompts');
const generateAnalysisRoutes = require('./analytics/generateAnalysis');
const exportRoutes = require('./analytics/export');
const reportRoutes = require('./analytics/reports');
const scopeRoutes = require('./analytics/scopes');
const {
    HIDDEN_SYSTEM_CATEGORIES,
    ANALYSIS_REPORT_SECTION_TITLES,
    buildAnalysisReportTitle,
    buildPeriodContext,
    normalizeSender,
    buildCategoryDedupeMap,
    buildOverallDedupeStats,
    mergeCategoryDedupeStats,
} = require('./analytics/shared');

router.use(weeklyReportRoutes);
router.use(promptRoutes);
router.use(generateAnalysisRoutes);
router.use(exportRoutes);
router.use(reportRoutes);
router.use(scopeRoutes);

module.exports = router;
module.exports._internal = {
    HIDDEN_SYSTEM_CATEGORIES,
    buildPeriodContext,
    normalizeSender,
    buildCategoryDedupeMap,
    buildOverallDedupeStats,
    mergeCategoryDedupeStats,
    ANALYSIS_REPORT_SECTION_TITLES,
    buildAnalysisReportTitle,
    buildOverviewSection: generateAnalysisRoutes.buildOverviewSection,
    composeAnalysisReport: generateAnalysisRoutes.composeAnalysisReport,
    replaceOverviewSection: generateAnalysisRoutes.replaceOverviewSection,
    getAnalysisPromptContext: promptRoutes.getAnalysisPromptContext,
    getDefaultAnalysisPrompt: promptRoutes.getDefaultAnalysisPrompt,
    generateAnalysisAiResponse: generateAnalysisRoutes.generateAnalysisAiResponse,
    generatePlaceholderAnalysis: generateAnalysisRoutes.generatePlaceholderAnalysis,
    selectAnalysisPromptTemplate: generateAnalysisRoutes.selectAnalysisPromptTemplate,
};
