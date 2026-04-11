/**
 * Rate Limiting Middleware
 * 
 * 用于限制敏感接口的请求频率，防止暴力破解和滥用。
 */

// Simple in-memory rate limiter (no external dependencies)
// For production, consider using redis-based solutions like 'rate-limit-redis'

const rateLimitStore = new Map();

/**
 * Create a rate limiter middleware
 * @param {Object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.max - Maximum requests per window
 * @param {string} options.message - Error message when limit exceeded
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 100, message = '请求过于频繁，请稍后再试' } = {}) {
    return (req, res, next) => {
        // Use IP as identifier (consider X-Forwarded-For in production behind proxy)
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        const key = `${ip}:${req.path}`;
        const now = Date.now();

        // Get or create entry
        let entry = rateLimitStore.get(key);

        if (!entry || now > entry.resetTime) {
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
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10, // 10 attempts per window
    message: '登录尝试次数过多，请15分钟后再试'
});

const apiLimiter = createRateLimiter({
    windowMs: 60 * 1000, // 1 minute
    max: 100, // 100 requests per minute
    message: 'API 请求过于频繁，请稍后再试'
});

const aiLimiter = createRateLimiter({
    windowMs: 60 * 1000, // 1 minute
    max: 20, // 20 AI requests per minute
    message: 'AI 请求过于频繁，请稍后再试'
});

// Cleanup old entries periodically (every 5 minutes)
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimitStore) {
        if (now > entry.resetTime) {
            rateLimitStore.delete(key);
        }
    }
}, 5 * 60 * 1000);

module.exports = {
    createRateLimiter,
    loginLimiter,
    apiLimiter,
    aiLimiter
};
