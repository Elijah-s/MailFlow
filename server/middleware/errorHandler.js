/**
 * Global Error Handling Middleware
 * 
 * Catches all errors from routes and sends consistent error responses
 */

module.exports = (err, req, res, _next) => {
    // Log error for debugging
    console.error('[Error Handler]', {
        message: err.message,
        stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
        path: req.path,
        method: req.method,
    });

    const rawStatusCode = err.statusCode || err.status || 500;
    const statusCode = rawStatusCode >= 400 && rawStatusCode < 600 ? rawStatusCode : 500;
    const expose = Boolean(err.expose) || statusCode < 500 || process.env.NODE_ENV === 'development';
    const message = expose ? (err.message || 'Internal server error') : 'Internal server error';
    const code = expose && err.code ? err.code : 'HTTP_ERROR';

    res.status(statusCode).json({
        error: message,
        code,
        requestId: req.id || null,
        ...(process.env.NODE_ENV === 'development' && {
            stack: err.stack,
            details: err.details
        })
    });
};
