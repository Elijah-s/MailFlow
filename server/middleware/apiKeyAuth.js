/**
 * API Key 验证中间件
 * 用于外部 API 接口的鉴权
 */

const apiKeyAuth = (req, res, next) => {
    const apiKey = req.headers['x-api-key'];
    const validApiKey = process.env.EXTERNAL_API_KEY;

    // 检查是否配置了 API Key
    if (!validApiKey) {
        console.error('[API Key Auth] EXTERNAL_API_KEY 未配置');
        return res.status(500).json({ error: 'API Key not configured' });
    }

    // 检查请求是否携带 API Key
    if (!apiKey) {
        return res.status(401).json({ error: 'API Key is required' });
    }

    // 验证 API Key
    if (apiKey !== validApiKey) {
        console.warn(`[API Key Auth] 无效的 API Key 尝试, IP: ${req.ip}`);
        return res.status(401).json({ error: 'Invalid API Key' });
    }

    next();
};

module.exports = apiKeyAuth;
