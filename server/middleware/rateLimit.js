/**
 * Rate Limiting Middleware
 * 
 * 用于限制敏感接口的请求频率，防止暴力破解和滥用。
 */

// Simple in-memory rate limiter (no external dependencies)
// For production, consider using redis-based solutions like 'rate-limit-redis'

const rateLimitStore = new Map();
const MAX_STORE_ENTRIES = 20000;
let limiterSequence = 0;
const { getClientIp } = require('../utils/requestIp');

function pruneStoreIfNeeded(now) {
    if (rateLimitStore.size < MAX_STORE_ENTRIES) return;
    for (const [k, entry] of rateLimitStore) {
        if (now > entry.resetTime) {
            rateLimitStore.delete(k);
        }
    }
    while (rateLimitStore.size >= MAX_STORE_ENTRIES) {
        const oldestKey = rateLimitStore.keys().next().value;
        if (oldestKey === undefined) break;
        rateLimitStore.delete(oldestKey);
    }
}

/**
 * Create a rate limiter middleware
 * @param {Object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.max - Maximum requests per window
 * @param {string} options.message - Error message when limit exceeded
 * @param {string} [options.name] - Stable bucket prefix immune to URL case/param variations
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 100, message = '请求过于频繁，请稍后再试', name } = {}) {
    const bucketName = name || `limiter-${++limiterSequence}`;
    return async (req, res, next) => {
        const ip = getClientIp(req);
        const principal = req.user?.id ? `u:${req.user.id}` : `ip:${ip}`;
        const key = `${bucketName}:${principal}`;
        const now = Date.now();

        // Get or create entry
        let entry = rateLimitStore.get(key);

        const {split,count}=require('../services/sharedState');
        if (split()) {
            try {entry=await count(key,windowMs);} catch {return res.status(503).end();}
        } else if (!entry || now > entry.resetTime) {
            pruneStoreIfNeeded(now);
            // Create new window
            entry = {
                count: 1,
                resetTime: now + windowMs
            };
            rateLimitStore.set(key, entry);
        } else {
            entry.count++;
        }

        // Set rate limit headers
        res.setHeader('X-RateLimit-Limit', max);
        res.setHeader('X-RateLimit-Remaining', Math.max(0, max - entry.count));
        res.setHeader('X-RateLimit-Reset', Math.ceil(entry.resetTime / 1000));

        if (entry.count > max) {
            return res.status(429).json({
                error: message,
                retryAfter: Math.ceil((entry.resetTime - now) / 1000)
            });
        }

        next();
    };
}

// Pre-configured limiters for common use cases
const loginLimiter = createRateLimiter({
    name: 'login',
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10, // 10 attempts per window
    message: '登录尝试次数过多，请15分钟后再试'
});

const apiLimiter = createRateLimiter({
    name: 'api',
    windowMs: 60 * 1000, // 1 minute
    max: 100, // 100 requests per minute
    message: 'API 请求过于频繁，请稍后再试'
});

const aiLimiter = createRateLimiter({
    name: 'ai',
    windowMs: 60 * 1000, // 1 minute
    max: 20, // 20 AI requests per minute
    message: 'AI 请求过于频繁，请稍后再试'
});

const uploadLimiter = createRateLimiter({
    name: 'upload',
    windowMs: 60 * 1000,
    max: 30,
    message: '上传请求过于频繁，请稍后再试'
});

const reportLimiter = createRateLimiter({
    name: 'report',
    windowMs: 60 * 1000,
    max: 10,
    message: '报表请求过于频繁，请稍后再试'
});

const profileLimiter = createRateLimiter({
    name: 'profile',
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: '个人资料修改过于频繁，请稍后再试'
});

const shareLimiter = createRateLimiter({
    name: 'share',
    windowMs: 60 * 1000,
    max: 30,
    message: '分享链接访问过于频繁，请稍后再试'
});

const composeLimiter = createRateLimiter({
    name: 'compose',
    windowMs: 60 * 1000,
    max: 10,
    message: '主动发送邮件过于频繁，请 1 分钟后再试'
});

// Cleanup old entries periodically (every 5 minutes)
const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimitStore) {
        if (now > entry.resetTime) {
            rateLimitStore.delete(key);
        }
    }
}, 5 * 60 * 1000);
cleanupInterval.unref?.();

module.exports = {
    createRateLimiter,
    loginLimiter,
    apiLimiter,
    aiLimiter,
    uploadLimiter,
    reportLimiter,
    profileLimiter,
    shareLimiter,
    composeLimiter,
};
