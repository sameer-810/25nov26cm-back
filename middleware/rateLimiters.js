const rateLimit = require("express-rate-limit");

const isProd = process.env.NODE_ENV === "production";

// Shared JSON response for throttled requests.
const handler = (req, res) =>
  res.status(429).json({ message: "Too many requests, please try again later." });

/**
 * General limiter for the whole API. Generous enough for normal dashboard use
 * (many parallel widget requests) but caps abusive traffic. Disabled outside
 * production so local development and seeding are never throttled.
 */
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => !isProd,
  handler,
});

/**
 * Strict limiter for credential-checking endpoints (login, password
 * change). Applies in every environment to prevent brute-force and
 * credential-stuffing even during testing.
 */
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // Overridable so automated test suites that log in many times are not
  // throttled; production keeps the strict default.
  max: Number(process.env.AUTH_RATE_LIMIT_MAX) > 0 ? Number(process.env.AUTH_RATE_LIMIT_MAX) : 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler,
});

// Anonymous ticket intake is intentionally much tighter than dashboard traffic.
const publicTicketLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.PUBLIC_TICKET_RATE_LIMIT_MAX) > 0 ? Number(process.env.PUBLIC_TICKET_RATE_LIMIT_MAX) : 8,
  standardHeaders: true,
  legacyHeaders: false,
  handler,
});

module.exports = { apiLimiter, authLimiter, publicTicketLimiter };
