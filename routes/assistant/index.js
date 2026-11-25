const express = require("express");
const { authMiddleware } = require("../../middleware/auth");
const { asyncHandler } = require("../../middleware/errorHandler");
const Organization = require("../../models/Organization");
const { httpError } = require("../../utils/identity");

// Assistant module router, mounted at /api/assistant.
const router = express.Router();

// Same account checks as tickets, plus the organization's assistant settings.
const requireAssistant = asyncHandler(async (req, _res, next) => {
  if (req.user.role === "superadmin") return next();
  if (req.user.mustChangePassword) throw httpError(403, "Change your password first");
  const org = await Organization.findById(req.user.organizationId).select("isActive type features").lean();
  if (!org || !org.isActive) throw httpError(403, "Your organization is not active");
  if (org.features?.assistant === false) throw httpError(403, "The assistant is disabled for your organization");
  req.organization = org;
  next();
});

router.use(authMiddleware, requireAssistant);

router.use("/knowledge", require("./knowledge"));
router.use("/admin", require("./admin"));
router.use("/", require("./chat"));

module.exports = router;
