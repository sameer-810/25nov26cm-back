const express = require("express");
const McqAttempt = require("../../models/McqAttempt");
const McqTest = require("../../models/McqTest");
const { authMiddleware } = require("../../middleware/auth");
const { asyncHandler } = require("../../middleware/errorHandler");
const { getScreenshotUrl, isScreenshotId } = require("../../utils/mcq/mediaStorage");
const { httpError, isTaker, isAdmin, requireOrg, sameId, canAccessTest } = require("../../utils/mcq/scope");

const router = express.Router();

// Screenshots are loaded by <img>, which cannot set headers, so the bearer
// token may also be supplied as ?token=. It is then verified by the regular
// auth middleware.
function tokenFromQuery(req, _res, next) {
  if (!req.headers.authorization && typeof req.query.token === "string" && req.query.token) {
    req.headers.authorization = `Bearer ${req.query.token}`;
  }
  next();
}

router.get("/:fileId", tokenFromQuery, authMiddleware, requireOrg, asyncHandler(async (req, res) => {
  const { fileId } = req.params;
  if (!isScreenshotId(fileId)) throw httpError(400, "Invalid file ID");

  const attempt = await McqAttempt.findOne({ organizationId: req.user.organizationId, "proctorLog.screenshotFileId": fileId }).select("studentId testId");
  if (!attempt) throw httpError(404, "Screenshot not found");

  if (isTaker(req.user)) {
    if (!sameId(attempt.studentId, req.user._id)) throw httpError(403, "Access denied");
  } else if (!isAdmin(req.user)) {
    // Teachers see proctoring evidence only for tests they own or were given.
    const test = await McqTest.findById(attempt.testId);
    if (!test || !(await canAccessTest(test, req.user))) throw httpError(403, "Access denied");
  }

  // The image itself is served by Cloudinary through a signed URL.
  res.set("Cache-Control", "private, no-store");
  res.redirect(await getScreenshotUrl(fileId, req.user.organizationId));
}));

module.exports = router;
