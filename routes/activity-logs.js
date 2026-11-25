const express = require("express");
const ActivityLog = require("../models/ActivityLog");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId } = require("../utils/identity");
const { teamMemberIds } = require("../utils/team");

const router = express.Router();
router.use(authMiddleware);

const clampInt = (value, fallback, min, max) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// Managers and teachers see their own activity and that of the people they
// look after; org admins see the whole organization.
async function scopedUserIds(user) {
  return [user._id, ...(await teamMemberIds(user, { includeInactive: true }))];
}

router.get("/", ...roleMiddleware("org_admin", "superadmin", "manager", "teacher"), asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  const { action, userId, startDate, endDate } = req.query;
  const page = clampInt(req.query.page, 1, 1, 10000);
  const limit = clampInt(req.query.limit, 50, 1, 200);
  const filter = {};

  if (role === "superadmin") {
    if (req.query.organizationId) {
      if (!isObjectId(String(req.query.organizationId))) return res.status(400).json({ message: "Invalid organizationId" });
      filter.organizationId = req.query.organizationId;
    }
  } else {
    filter.organizationId = organizationId;
  }

  if (action) filter.action = String(action).slice(0, 100);
  if (userId) {
    if (!isObjectId(String(userId))) return res.status(400).json({ message: "Invalid userId" });
    filter.userId = userId;
  }
  if (role === "manager" || role === "teacher") {
    const allowed = await scopedUserIds(req.user);
    if (filter.userId) {
      if (!allowed.some((id) => String(id) === String(filter.userId))) return res.json({ logs: [], total: 0, page, totalPages: 0 });
    } else {
      filter.userId = { $in: allowed };
    }
  }

  if (startDate || endDate) {
    if ((startDate && !DATE_ONLY.test(String(startDate))) || (endDate && !DATE_ONLY.test(String(endDate)))) {
      return res.status(400).json({ message: "startDate and endDate must be YYYY-MM-DD" });
    }
    filter.timestamp = {};
    if (startDate) filter.timestamp.$gte = new Date(`${startDate}T00:00:00.000Z`);
    if (endDate) filter.timestamp.$lte = new Date(`${endDate}T23:59:59.999Z`);
  }

  const total = await ActivityLog.countDocuments(filter);
  const logs = await ActivityLog.find(filter)
    .populate("userId", "firstName lastName username role")
    .sort({ timestamp: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  return res.json({ logs, total, page, totalPages: Math.ceil(total / limit) });
}));

module.exports = router;
