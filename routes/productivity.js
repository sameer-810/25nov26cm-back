const express = require("express");
const router = express.Router();
const ProductivityLog = require("../models/ProductivityLog");
const TimeEntry = require("../models/TimeEntry");
const Task = require("../models/Task");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidDateString, addDays, partsInZone } = require("../utils/dates");
const { getOrgTimezone, getOrgToday } = require("../utils/orgTime");
const { assertOrgUsers } = require("../utils/refs");
const { COUNTED } = require("../utils/timeEntries");

router.use(authMiddleware);

const PERIOD_DAYS = { daily: 0, weekly: 6, monthly: 29, yearly: 364 };

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  const period = Object.prototype.hasOwnProperty.call(PERIOD_DAYS, req.query.period) ? req.query.period : "daily";
  if (!organizationId) return res.status(403).json({ message: "Organization required" });

  const today = await getOrgToday(organizationId);
  const startDate = addDays(today, -PERIOD_DAYS[period]);

  // Only admins and managers see other people's productivity; everyone else sees their own.
  const staff = ["org_admin", "manager"].includes(role);
  const filter = { organizationId, date: { $gte: startDate, $lte: today } };
  if (!staff) filter.userId = _id;
  else if (req.query.userId) {
    if (!isObjectId(String(req.query.userId))) return res.status(400).json({ message: "Invalid userId" });
    filter.userId = req.query.userId;
  }

  const logs = await ProductivityLog.find(filter)
    .populate("userId", "firstName lastName email role")
    .sort({ productivityScore: -1, date: -1 })
    .limit(500);

  const topPerformers = !staff ? [] : await ProductivityLog.find({ organizationId, date: { $gte: startDate, $lte: today } })
    .populate("userId", "firstName lastName email role")
    .sort({ productivityScore: -1 })
    .limit(10);

  return res.json({ logs, topPerformers, period });
}));

router.post("/calculate", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  const { date } = req.body;
  const { organizationId } = req.user;
  if (!req.body.userId || !date) return res.status(400).json({ message: "userId and date are required" });
  if (!isValidDateString(date)) return res.status(400).json({ message: "date must be YYYY-MM-DD" });
  const [userId] = await assertOrgUsers(req.body.userId, organizationId, "userId", { activeOnly: false });

  const timeEntries = await TimeEntry.find({ userId, organizationId, date, ...COUNTED });
  const totalWorkTime = timeEntries.reduce((sum, e) => sum + (e.duration || 0), 0);
  // ponytail: idle time is not measured anywhere, so productive time is a fixed 80% estimate of tracked time.
  const productiveTime = Math.round(totalWorkTime * 0.8);
  const idleTime = totalWorkTime - productiveTime;

  // Tasks count on the day they were completed, in the organization's time zone.
  const timezone = await getOrgTimezone(organizationId);
  const windowStart = new Date(`${addDays(date, -1)}T00:00:00Z`);
  const windowEnd = new Date(`${addDays(date, 2)}T00:00:00Z`);
  const completed = await Task.find({
    organizationId, assignedTo: userId, status: "completed", completedAt: { $gte: windowStart, $lt: windowEnd },
  }).select("completedAt");
  const tasksCompleted = completed.filter((t) => partsInZone(t.completedAt, timezone).date === date).length;

  const productivityScore = Math.min(
    100,
    Math.round((productiveTime / Math.max(totalWorkTime, 1)) * 60 + tasksCompleted * 5)
  );

  const log = await ProductivityLog.findOneAndUpdate(
    { userId, date, organizationId },
    { userId, date, organizationId, totalWorkTime, productiveTime, idleTime, tasksCompleted, productivityScore },
    { new: true, upsert: true, runValidators: true }
  );
  return res.json(log);
}));

module.exports = router;
