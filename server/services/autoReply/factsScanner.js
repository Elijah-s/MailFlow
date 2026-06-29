/**
 * factsScanner.js — URL / 价格 / 数字白名单扫描
 *
 * Layer 1.2 输出扫描的一部分：
 * - 扫描回复文本中的 URL，验证是否在 _facts.json.allowedUrls 白名单中
 * - 扫描回复文本中的价格，验证是否在 _facts.json.pricing 中
 * - 扫描回复文本中的折扣百分比，验证是否在 _facts.json.discounts 中
 */

const fs = require('fs');
const path = require('path');

let _facts = null;

/**
 * 加载 _facts.json
 * @param {string} factsPath - facts.json 路径，默认 knowledge/_facts.json
 * @returns {object} facts 对象
 */
function loadFacts(factsPath = path.join(process.cwd(), 'knowledge', '_facts.json')) {
    if (_facts) return _facts;
    try {
        const raw = fs.readFileSync(factsPath, 'utf-8');
        _facts = JSON.parse(raw);
        return _facts;
    } catch (err) {
        console.error('[FactsScanner] Failed to load facts:', err.message);
        return { allowedUrls: [], pricing: {}, discounts: {}, products: [], features: [] };
    }
}

/**
 * 重新加载 facts（用于热重载）
 */
function reloadFacts() {
    _facts = null;
    return loadFacts();
}

/**
 * 扫描回复文本中的 URL
 * @param {string} replyText - 回复文本
 * @param {string[]} allowedUrls - 允许的 URL 前缀列表
 * @returns {{ passed: boolean, issues: Array<{ type: string, value: string }> }}
 */
function scanUrls(replyText, allowedUrls) {
    const issues = [];
    const urlRegex = /https?:\/\/[^\s<>")\]]+/g;
    const urls = replyText.match(urlRegex) || [];

    for (const url of urls) {
        const isAllowed = allowedUrls.some(allowed => url.startsWith(allowed));
        if (!isAllowed) {
            issues.push({ type: 'url_not_whitelisted', value: url });
        }
    }

    return { passed: issues.length === 0, issues };
}

/**
 * 扫描回复文本中的价格
 * @param {string} replyText - 回复文本
 * @param {object} pricing - 价格白名单 { free: "$0/month", ... }
 * @returns {{ passed: boolean, issues: Array<{ type: string, value: string }> }}
 */
function scanPrices(replyText, pricing) {
    const issues = [];
    const priceRegex = /\$\d+(?:\.\d+)?(?:\/\w+)?/g;
    const prices = replyText.match(priceRegex) || [];
    const allowedPrices = Object.values(pricing || {});

    for (const price of prices) {
        if (!allowedPrices.includes(price)) {
            issues.push({ type: 'price_not_in_facts', value: price });
        }
    }

    return { passed: issues.length === 0, issues };
}

/**
 * 扫描回复文本中的折扣百分比
 * @param {string} replyText - 回复文本
 * @param {object} discounts - 折扣白名单 { studentDiscount: "20%", ... }
 * @returns {{ passed: boolean, issues: Array<{ type: string, value: string }> }}
 */
function scanDiscounts(replyText, discounts) {
    const issues = [];
    const discountRegex = /\d+%/g;
    const foundDiscounts = replyText.match(discountRegex) || [];
    const allowedDiscounts = Object.values(discounts || {});

    for (const discount of foundDiscounts) {
        if (!allowedDiscounts.includes(discount)) {
            issues.push({ type: 'discount_not_in_facts', value: discount });
        }
    }

    return { passed: issues.length === 0, issues };
}

/**
 * 扫描回复文本，验证所有事实是否在白名单中
 * @param {string} replyText - 回复文本
 * @param {object} [facts] - facts 对象，如果不传则自动加载
 * @returns {{ passed: boolean, issues: Array<{ type: string, value: string }> }}
 */
function scanReply(replyText, facts) {
    if (!facts) facts = loadFacts();

    const urlResult = scanUrls(replyText, facts.allowedUrls || []);
    const priceResult = scanPrices(replyText, facts.pricing || {});
    const discountResult = scanDiscounts(replyText, facts.discounts || {});

    const allIssues = [
        ...urlResult.issues,
        ...priceResult.issues,
        ...discountResult.issues,
    ];

    return {
        passed: allIssues.length === 0,
        issues: allIssues,
        details: {
            urls: urlResult,
            prices: priceResult,
            discounts: discountResult,
        },
    };
}

module.exports = {
    loadFacts,
    reloadFacts,
    scanUrls,
    scanPrices,
    scanDiscounts,
    scanReply,
};
