/**
 * Global Error Handling Middleware
 * 
 * Catches all errors from routes and sends consistent error responses
 */

module.exports = (err, req, res, next) => {
    // Log error for debugging
    console.error('[Error Handler]', {
        message: err.message,
        stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
        path: req.path,
        method: req.method,
    });

    // Default to 500 server error
    const statusCode = err.statusCode || err.status || 500;
    const message = err.message || 'Internal server error';

    // Send error response
    res.status(statusCode).json({
        error: message,
        ...(process.env.NODE_ENV === 'development' && {
            stack: err.stack,
            details: err.details
        })
    });
};
