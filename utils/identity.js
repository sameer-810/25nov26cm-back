const mongoose = require("mongoose");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const normalizeEmail = (value) => String(value || "").trim().toLowerCase();
const isValidEmail = (value) => EMAIL_PATTERN.test(value) && value.length <= 254;
const isObjectId = (value) => typeof value === "string" && /^[a-f0-9]{24}$/i.test(value) && mongoose.Types.ObjectId.isValid(value);

// Lightweight request-validation error carrying an HTTP status; the central
// error handler turns it into { message }.
function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.expose = true; // written for the user, so shown even for a 5xx in production
  return err;
}

module.exports = { normalizeEmail, isValidEmail, isObjectId, httpError };
