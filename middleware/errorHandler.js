const isProd = process.env.NODE_ENV === "production";

/**
 * Wraps an async route handler so any rejected promise is forwarded to the
 * centralized error handler instead of crashing the process or hanging the
 * request. Usage: router.get("/", asyncHandler(async (req, res) => { ... }))
 */
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

/** 404 handler for unmatched routes. Must be registered after all routes. */
const notFoundHandler = (req, res) => {
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
};

/**
 * Centralized error handler. Normalizes common error shapes (Mongoose
 * validation/cast/duplicate-key, JWT) into meaningful status codes and never
 * leaks stack traces or internal messages to clients in production.
 */
// eslint-disable-next-line no-unused-vars -- Express requires the 4-arg signature
const errorHandler = (err, req, res, next) => {
  let status = err.statusCode || err.status || 500;
  let message = err.message || "Server error";

  if (err.name === "ValidationError") {
    status = 400;
    message = Object.values(err.errors || {})
      .map((e) => e.message)
      .join(", ") || "Validation failed";
  } else if (err.name === "CastError") {
    status = 400;
    message = `Invalid value for field "${err.path}"`;
  } else if (err.code === 11000) {
    status = 409;
    const field = Object.keys(err.keyValue || {})[0] || "field";
    message = `A record with that ${field} already exists`;
  } else if (err.name === "MulterError") {
    status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    message = err.code === "LIMIT_FILE_SIZE" ? "The uploaded file is too large" : "Invalid file upload";
  } else if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") {
    status = 401;
    message = "Invalid or expired token";
  }

  if (status >= 500) {
    console.error(`[error] ${req.method} ${req.originalUrl}:`, err);
    if (isProd && !err.expose) message = "Server error";
  }

  res.status(status).json({ message });
};

module.exports = { asyncHandler, notFoundHandler, errorHandler };
