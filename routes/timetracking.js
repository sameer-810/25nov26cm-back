const express = require("express");
const TimeEntry = require("../models/TimeEntry");
const TimeBreak = require("../models/TimeBreak");
const User = require("../models/User");
const Organization = require("../models/Organization");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { createNotification } = require("../utils/notifier");
const { assertLocationAllowed } = require("../utils/location");
const { getOrgToday, getOrgTimezone } = require("../utils/orgTime");
const { isValidDateString, weekRange, monthRange, partsInZone } = require("../utils/dates");
const { isObjectId, httpError } = require("../utils/identity");
const { can } = require("../utils/permissions");
const { logActivity } = require("../utils/activityLogger");
const { teamMemberIds } = require("../utils/team");
const {
  calcDuration, assertNoOverlap, historyItem, workFields, canApprove, approvableUserIds, loadApprovable,
} = require("../utils/timeEntries");
const { BREAKS, LECTURES, runningAway, awayMessage, stopAway, lectureOptions, startLecture, stopLecture } = require("../utils/timeLectures");

const router = express.Router();

// Who may log time at all is the timeTracking permission, checked in authMiddleware.
router.use(authMiddleware);

// Reading other people's time: admins, and anyone with the Employee Time Tracking permission.
const canSeeTeamTime = (user) => user.role === "superadmin" || can(user, "teamTimeTracking");

function dateFilterFrom(query) {
  const { date, startDate, endDate } = query;
  if (date !== undefined) {
    if (!isValidDateString(date)) throw httpError(400, "date must be YYYY-MM-DD");
    return date;
  }
  if (startDate || endDate) {
    if (!isValidDateString(startDate) || !isValidDateString(endDate)) throw httpError(400, "startDate and endDate must be YYYY-MM-DD");
    return { $gte: startDate, $lte: endDate };
  }
  return undefined;
}

const taskNameFrom = (value) => String(value || "").trim().slice(0, 200);

async function assertLocation(req) {
  const org = await Organization.findById(req.user.organizationId).lean();
  assertLocationAllowed(req.user, org, req.body.latitude, req.body.longitude, "log time");
}

// ---- Timer: measured by the server's clock, so it counts without approval. ----

router.get("/timer", asyncHandler(async (req, res) => {
  res.json(await TimeEntry.findOne({ userId: req.user._id, status: "running" }));
}));

router.post("/timer/start", asyncHandler(async (req, res) => {
  const taskName = taskNameFrom(req.body.taskName);
  if (!taskName) throw httpError(400, "Task name is required");
  const away = await runningAway(req.user._id);
  if (away) throw httpError(409, awayMessage(away));
  await assertLocation(req);
  const now = new Date();
  const { date, time } = partsInZone(now, await getOrgTimezone(req.user.organizationId));
  let entry;
  try {
    entry = await TimeEntry.create({
      userId: req.user._id, organizationId: req.user.organizationId, date, taskName,
      description: String(req.body.description || "").slice(0, 1000),
      ...(await workFields(req.body, req.user.organizationId)),
      startTime: time, source: "timer", status: "running", startedAt: now,
      history: [historyItem(req.user, "started")],
    });
  } catch (err) {
    if (err.code === 11000) throw httpError(409, "A timer is already running. Stop it first.");
    throw err;
  }
  // A break or lecture that started in the same instant wins; this timer is undone.
  const raced = await runningAway(req.user._id);
  if (raced) {
    await TimeEntry.deleteOne({ _id: entry._id });
    throw httpError(409, awayMessage(raced));
  }
  res.status(201).json(entry);
}));

router.post("/timer/stop", asyncHandler(async (req, res) => {
  const entry = await TimeEntry.findOne({ userId: req.user._id, status: "running" });
  if (!entry) throw httpError(404, "No timer is running");
  await assertLocation(req);
  res.json(await stopTimer(req.user, entry, new Date()));
}));

// Saves a running work timer as of `now`. Used by Stop and by Start Break.
async function stopTimer(user, entry, now) {
  const { date, time } = partsInZone(now, await getOrgTimezone(user.organizationId));
  const minutes = Math.max(1, Math.round((now - entry.startedAt) / 60000));
  const overnight = date !== entry.date;
  await assertNoOverlap(entry.userId, entry.date, entry.startTime, time, overnight, entry._id);
  // Only the request that flips it from running stops it; a double click finds nothing to stop.
  const stopped = await TimeEntry.findOneAndUpdate(
    { _id: entry._id, status: "running" },
    { $set: { endTime: time, overnight, duration: minutes, status: "approved" }, $push: { history: historyItem(user, "stopped") } },
    { new: true },
  );
  if (!stopped) throw httpError(409, "This timer was already stopped");
  return stopped;
}

// Completed breaks or lectures for a date range: your own, or a member's for those who may read team time.
const listAway = (kind) => asyncHandler(async (req, res) => {
  let userId = req.user._id;
  if (req.query.userId && String(req.query.userId) !== String(req.user._id)) {
    if (!canSeeTeamTime(req.user)) return res.status(403).json({ message: "Access denied" });
    await loadReportableUser(req, req.query.userId);
    userId = req.query.userId;
  }
  const filter = { userId, status: "completed", ...kind };
  const date = dateFilterFrom(req.query);
  if (date !== undefined) filter.date = date;
  res.json(await TimeBreak.find(filter).sort({ date: -1, startTime: 1 }).limit(1000));
});

// ---- Breaks: the work timer is saved first, then the break runs on its own. ----
// Breaks are TimeBreak records, never TimeEntry, so no work total, approval or task count sees them.

router.get("/break", asyncHandler(async (req, res) => {
  res.json(await TimeBreak.findOne({ userId: req.user._id, status: "running", ...BREAKS }));
}));

router.post("/break/start", asyncHandler(async (req, res) => {
  const away = await runningAway(req.user._id);
  if (away) throw httpError(409, away.kind === "lecture" ? awayMessage(away) : "A break is already running");
  const entry = await TimeEntry.findOne({ userId: req.user._id, status: "running" });
  if (!entry) throw httpError(400, "Start a work task before taking a break");
  await assertLocation(req);
  const now = new Date();
  // The work ends and the break begins at the same instant, so the two never overlap.
  // A second click finds the timer already stopped and gets a 409 before any break is made.
  const stopped = await stopTimer(req.user, entry, now);
  const { date, time } = partsInZone(now, await getOrgTimezone(req.user.organizationId));
  try {
    const onBreak = await TimeBreak.create({ userId: req.user._id, organizationId: req.user.organizationId, date, startTime: time, startedAt: now });
    res.status(201).json({ break: onBreak, entry: stopped });
  } catch (err) {
    if (err.code === 11000) throw httpError(409, "A break is already running");
    throw err;
  }
}));

// Work is not resumed after a break: the person starts a task again.
router.post("/break/stop", asyncHandler(async (req, res) => {
  const running = await TimeBreak.findOne({ userId: req.user._id, status: "running", ...BREAKS });
  if (!running) throw httpError(404, "No break is running");
  res.json(await stopAway(req.user, running));
}));

router.get("/breaks", listAway(BREAKS));

// ---- Lectures: time spent teaching. Never work, never waiting for approval, never a task. ----
// In an academy, starting one makes (or starts) the Lecture record and stopping it completes it;
// attendance and progress then live in the Lectures module (utils/timeLectures.js).

router.get("/lecture", asyncHandler(async (req, res) => {
  res.json(await TimeBreak.findOne({ userId: req.user._id, status: "running", ...LECTURES }).populate("lectureId", "title batchId status"));
}));

router.get("/lecture/options", asyncHandler(async (req, res) => {
  res.json(await lectureOptions(req.user));
}));

router.post("/lecture/start", asyncHandler(async (req, res) => {
  await assertLocation(req);
  res.status(201).json(await startLecture(req.user, req.body));
}));

router.post("/lecture/stop", asyncHandler(async (req, res) => {
  res.json(await stopLecture(req.user));
}));

router.get("/lectures", listAway(LECTURES));

// ---- Manual entries: any date up to today, waiting for a manager's approval. ----

router.post("/", asyncHandler(async (req, res) => {
  const { description, startTime, endTime } = req.body;
  const taskName = taskNameFrom(req.body.taskName);
  if (!taskName || !startTime || !endTime) {
    return res.status(400).json({ message: "Task name, start time, and end time are required" });
  }
  await assertLocation(req);

  const today = await getOrgToday(req.user.organizationId);
  const date = req.body.date !== undefined ? req.body.date : today;
  if (!isValidDateString(date)) throw httpError(400, "date must be YYYY-MM-DD");
  if (date > today) throw httpError(400, "You can't log time for a future date");

  const overnight = req.body.overnight === true;
  const duration = calcDuration(startTime, endTime, overnight);
  await assertNoOverlap(req.user._id, date, startTime, endTime, overnight);

  const entry = await TimeEntry.create({
    userId: req.user._id,
    organizationId: req.user.organizationId,
    date, taskName,
    description: String(description || "").slice(0, 1000),
    ...(await workFields(req.body, req.user.organizationId)),
    startTime, endTime, overnight, duration,
    // Manual time always waits for a review, whoever logs it. Only the server sets source and status.
    source: "manual",
    status: "pending",
    history: [historyItem(req.user, "submitted")],
  });

  createNotification(req.user._id, req.user.organizationId, "time", "Time Entry Submitted", `${taskName} — ${startTime} to ${endTime} (waiting for approval)`);
  return res.status(201).json(entry);
}));

router.put("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Entry not found" });
  const entry = await TimeEntry.findOne({ _id: req.params.id, userId: req.user._id });
  if (!entry) return res.status(404).json({ message: "Entry not found" });
  if (entry.status === "running") throw httpError(400, "Stop the timer before editing it");

  const { taskName, description, startTime, endTime } = req.body;
  let timeChanged = false;
  if (startTime !== undefined || endTime !== undefined) {
    const start = startTime || entry.startTime;
    const end = endTime || entry.endTime;
    const overnight = req.body.overnight === true;
    const duration = calcDuration(start, end, overnight);
    timeChanged = start !== entry.startTime || end !== entry.endTime || overnight !== Boolean(entry.overnight);
    if (timeChanged) {
      await assertNoOverlap(entry.userId, entry.date, start, end, overnight, entry._id);
      Object.assign(entry, { startTime: start, endTime: end, overnight, duration });
    }
  }
  if (taskName !== undefined) {
    const name = taskNameFrom(taskName);
    if (!name) return res.status(400).json({ message: "Task name cannot be empty" });
    entry.taskName = name;
  }
  if (description !== undefined) entry.description = String(description).slice(0, 1000);
  Object.assign(entry, await workFields(req.body, req.user.organizationId));

  // Changed hours, or anything on a rejected entry, go back to the manager.
  if (timeChanged || entry.status === "rejected") {
    const was = entry.status;
    Object.assign(entry, { source: timeChanged ? "manual" : entry.source, status: "pending", reviewedBy: null, reviewedAt: undefined, rejectionReason: "" });
    entry.history.push(historyItem(req.user, "resubmitted", was === "rejected" ? "Changed after rejection" : "Hours changed"));
  } else {
    entry.history.push(historyItem(req.user, "edited"));
  }
  await entry.save();
  return res.json(entry);
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Entry not found" });
  const entry = await TimeEntry.findById(req.params.id);
  if (!entry) return res.status(404).json({ message: "Entry not found" });

  const isOwner = String(entry.userId) === String(req.user._id);
  const isPrivileged = ["org_admin", "manager", "superadmin"].includes(req.user.role);
  const sameOrg = req.user.role === "superadmin" || String(entry.organizationId) === String(req.user.organizationId);
  // A manager removes only their own team's entries; an admin anyone's in the organization.
  const inReach = req.user.role !== "manager" || (await teamMemberIds(req.user, { includeInactive: true })).some((id) => String(id) === String(entry.userId));
  if (!isOwner && !(isPrivileged && sameOrg && inReach)) return res.status(403).json({ message: "Access denied" });
  // An approved manual entry is a reviewed record: only a manager or admin can remove it.
  if (isOwner && !isPrivileged && entry.source === "manual" && entry.status === "approved") {
    throw httpError(403, "This entry was approved. Ask your manager to remove it.");
  }

  await TimeEntry.deleteOne({ _id: entry._id });
  await logActivity(req.user._id, entry.organizationId, "time_entry_deleted", `${entry.date} ${entry.startTime}-${entry.endTime} "${entry.taskName}" (${entry.status || "approved"})`, req.ip);
  return res.json({ message: "Entry deleted" });
}));

// ---- Approvals ----

router.get("/approvals", asyncHandler(async (req, res) => {
  if (!canApprove(req.user)) throw httpError(403, "Ask your admin for access to Approve Manual Time");
  const status = ["pending", "approved", "rejected"].includes(req.query.status) ? req.query.status : "pending";
  const filter = { organizationId: req.user.organizationId, userId: { $in: await approvableUserIds(req.user) }, source: "manual", status };
  const date = dateFilterFrom(req.query);
  if (date !== undefined) filter.date = date;
  const entries = await TimeEntry.find(filter)
    .populate("userId", "firstName lastName username role")
    .populate("projectId", "projectName")
    .sort({ date: -1, startTime: 1 })
    .limit(500);
  res.json(entries);
}));

async function review(req, res, approve) {
  const entry = await loadApprovable(req.user, req.params.id);
  if (entry.status !== "pending") throw httpError(400, `This entry is already ${entry.status}`);
  const reason = String(req.body.reason || "").trim();
  if (!approve && !reason) throw httpError(400, "Give a reason for rejecting");
  const updated = await TimeEntry.findOneAndUpdate(
    { _id: entry._id, status: "pending" },
    {
      $set: { status: approve ? "approved" : "rejected", reviewedBy: req.user._id, reviewedAt: new Date(), rejectionReason: approve ? "" : reason.slice(0, 500) },
      $push: { history: historyItem(req.user, approve ? "approved" : "rejected", reason) },
    },
    { new: true },
  );
  if (!updated) throw httpError(409, "Someone else reviewed this entry first");
  const label = `${updated.date} ${updated.startTime}-${updated.endTime} "${updated.taskName}"`;
  await logActivity(req.user._id, updated.organizationId, approve ? "time_entry_approved" : "time_entry_rejected", `${label}${approve ? "" : `: ${reason}`}`.slice(0, 500), req.ip);
  createNotification(updated.userId, updated.organizationId, "time", approve ? "Time Entry Approved" : "Time Entry Rejected", approve ? label : `${label} — ${reason}`);
  res.json(updated);
}

router.post("/:id/approve", asyncHandler((req, res) => review(req, res, true)));
router.post("/:id/reject", asyncHandler((req, res) => review(req, res, false)));

// ---- Reading entries ----

router.get("/my", asyncHandler(async (req, res) => {
  const filter = { userId: req.user._id, status: { $ne: "running" } };
  const date = dateFilterFrom(req.query);
  if (date !== undefined) filter.date = date;
  const entries = await TimeEntry.find(filter).populate("projectId", "projectName").sort({ date: -1, startTime: 1 }).limit(1000);
  return res.json(entries);
}));

// A privileged user may read another user's data only inside their own organization.
async function loadReportableUser(req, userId) {
  if (!isObjectId(String(userId))) throw httpError(400, "Invalid userId");
  const target = await User.findById(userId).select("organizationId");
  if (!target) throw httpError(404, "User not found");
  if (req.user.role !== "superadmin" && String(target.organizationId) !== String(req.user.organizationId)) {
    throw httpError(403, "Access denied");
  }
  return target;
}

router.get("/user/:userId", asyncHandler(async (req, res) => {
  if (!canSeeTeamTime(req.user)) return res.status(403).json({ message: "Access denied" });
  await loadReportableUser(req, req.params.userId);

  const filter = { userId: req.params.userId, status: { $ne: "running" } };
  const date = dateFilterFrom(req.query);
  if (date !== undefined) filter.date = date;
  const entries = await TimeEntry.find(filter).populate("projectId", "projectName").sort({ date: -1, startTime: 1 }).limit(1000);
  return res.json(entries);
}));

router.get("/org", asyncHandler(async (req, res) => {
  if (!canSeeTeamTime(req.user)) return res.status(403).json({ message: "Access denied" });
  if (!req.user.organizationId) return res.status(403).json({ message: "Organization required" });
  const filter = { organizationId: req.user.organizationId, status: { $ne: "running" } };
  const date = dateFilterFrom(req.query);
  if (date !== undefined) filter.date = date;
  const entries = await TimeEntry.find(filter)
    .populate("userId", "firstName lastName username role")
    .sort({ date: -1, startTime: 1 })
    .limit(500);
  return res.json(entries);
}));

router.get("/report", asyncHandler(async (req, res) => {
  const { userId, startDate, endDate, period } = req.query;
  let targetUserId = req.user._id;
  if (userId && String(userId) !== String(req.user._id)) {
    if (!canSeeTeamTime(req.user)) return res.status(403).json({ message: "Access denied" });
    await loadReportableUser(req, userId);
    targetUserId = userId;
  }
  let dateFilter;
  if (startDate || endDate) {
    if (!isValidDateString(startDate) || !isValidDateString(endDate)) throw httpError(400, "startDate and endDate must be YYYY-MM-DD");
    dateFilter = { $gte: startDate, $lte: endDate };
  } else {
    const today = await getOrgToday(req.user.organizationId);
    if (period === "daily") dateFilter = today;
    else if (period === "weekly") {
      const { start, end } = weekRange(today);
      dateFilter = { $gte: start, $lte: end };
    } else if (period === "yearly") {
      dateFilter = { $gte: `${today.slice(0, 4)}-01-01`, $lte: `${today.slice(0, 4)}-12-31` };
    } else {
      const { start, end } = monthRange(today);
      dateFilter = { $gte: start, $lte: end };
    }
  }

  const [all, away] = await Promise.all([
    TimeEntry.find({ userId: targetUserId, date: dateFilter, status: { $ne: "running" } }).sort({ date: -1, startTime: 1 }).limit(5000),
    TimeBreak.find({ userId: targetUserId, date: dateFilter, status: "completed" }).select("duration kind"),
  ]);
  const lectures = away.filter((a) => a.kind === "lecture");
  const breaks = away.filter((a) => a.kind !== "lecture");
  const minutesOf = (list) => list.reduce((sum, a) => sum + a.duration, 0);
  // Totals count approved time only; pending and rejected minutes are reported beside them.
  const counted = (e) => !["pending", "rejected"].includes(e.status);
  const entries = all.filter(counted);
  const sumOf = (status) => all.filter((e) => e.status === status).reduce((sum, e) => sum + e.duration, 0);

  const totalMinutes = entries.reduce((sum, e) => sum + e.duration, 0);
  const taskBreakdown = {};
  const dailyBreakdown = {};
  for (const e of entries) {
    taskBreakdown[e.taskName] = (taskBreakdown[e.taskName] || 0) + e.duration;
    dailyBreakdown[e.date] = (dailyBreakdown[e.date] || 0) + e.duration;
  }

  const split = (mins) => ({ minutes: mins, hours: Math.floor(mins / 60), remainingMinutes: mins % 60 });
  const taskReport = Object.entries(taskBreakdown)
    .map(([task, mins]) => ({ task, ...split(mins), percentage: totalMinutes > 0 ? Math.round((mins / totalMinutes) * 100) : 0 }))
    .sort((a, b) => b.minutes - a.minutes);
  const dailyReport = Object.entries(dailyBreakdown)
    .map(([date, mins]) => ({ date, ...split(mins) }))
    .sort((a, b) => b.date.localeCompare(a.date));

  // Production is all work that still stands: approved plus waiting. Rejected work isn't time spent.
  // Records never overlap (assertNoOverlap and one running activity), so the sum is the time spent.
  const productionMinutes = totalMinutes + sumOf("pending");
  const breakMinutes = minutesOf(breaks);
  const lectureMinutes = minutesOf(lectures);

  return res.json({
    totalMinutes,
    totalHours: Math.floor(totalMinutes / 60),
    remainingMinutes: totalMinutes % 60,
    totalEntries: entries.length,
    pendingMinutes: sumOf("pending"),
    rejectedMinutes: sumOf("rejected"),
    pendingEntries: all.filter((e) => e.status === "pending").length,
    totalTasks: all.filter((e) => e.status !== "rejected").length,
    productionMinutes,
    // Breaks and lectures are reported on their own and never added to the work totals above.
    breakMinutes,
    breakCount: breaks.length,
    lectureMinutes,
    lectureCount: lectures.length,
    totalSpentMinutes: productionMinutes + lectureMinutes + breakMinutes,
    taskReport,
    dailyReport,
    entries,
  });
}));

module.exports = router;
