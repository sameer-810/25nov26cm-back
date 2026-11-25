const express = require("express");
const McqSettings = require("../../models/McqSettings");
const { asyncHandler } = require("../../middleware/errorHandler");
const { logActivity } = require("../../utils/activityLogger");
const { httpError, requireAdmin, requireStaff } = require("../../utils/mcq/scope");

const router = express.Router();
router.use(requireStaff);

async function getOrCreate(organizationId) {
  return (await McqSettings.findOne({ organizationId })) || McqSettings.create({ organizationId });
}

router.get("/", asyncHandler(async (req, res) => {
  res.json(await getOrCreate(req.user.organizationId));
}));

function intInRange(value, min, max, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `${label} must be between ${min} and ${max}`);
  return n;
}

router.patch("/", requireAdmin, asyncHandler(async (req, res) => {
  const settings = await getOrCreate(req.user.organizationId);
  if (req.body.proctorWarningLimit !== undefined) {
    settings.proctorWarningLimit = intInRange(req.body.proctorWarningLimit, 1, 50, "Warning limit");
  }
  if (req.body.screenshotRetentionDays !== undefined) {
    settings.screenshotRetentionDays = intInRange(req.body.screenshotRetentionDays, 1, 365, "Screenshot retention");
  }
  settings.updatedBy = req.user._id;
  await settings.save();
  await logActivity(req.user._id, req.user.organizationId, "mcq_settings_updated", "Updated MCQ settings", req.ip);
  res.json(settings);
}));

module.exports = router;
