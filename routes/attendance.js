const express = require("express");
const Attendance = require("../models/Attendance");
const AttendanceHistory = require("../models/AttendanceHistory");
const AttendancePolicy = require("../models/AttendancePolicy");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { createAttendanceNotification } = require("./whatsapp");
const { assertLocationAllowed } = require("../utils/location");
const { isValidDateString, monthRange } = require("../utils/dates");
const { isObjectId, httpError } = require("../utils/identity");
const { teamMemberFilter } = require("../utils/team");
const { logActivity } = require("../utils/activityLogger");
const { can } = require("../utils/permissions");
const {
  nowInPolicyZone, findMatchingPolicy, assertAttendanceEnabled, loadMarkContext, checkIn, checkOut,
} = require("../utils/attendanceActions");

const router = express.Router();

router.use(authMiddleware);

const STAFF_ROLES = ["org_admin", "teacher", "manager"];
const MANUAL_STATUSES = ["present", "absent", "late", "half_day"];
const APPROVE_STATUSES = ["present", "absent", "late"];

// Which roles each staff role may mark or correct.
const ALLOWED_TARGETS = {
  teacher: ["student"],
  manager: ["employee"],
  org_admin: ["teacher", "student", "manager", "employee", "member"],
};

// A Member account takes part in attendance only when its admin ticked the Attendance switch.
const takesAttendance = (person) => person.role !== "member" || can(person, "attendance");

async function assertCanActOn(actor, targetUser) {
  if (!targetUser || String(targetUser.organizationId) !== String(actor.organizationId)) {
    throw httpError(403, "User not in your organization");
  }
  if (!ALLOWED_TARGETS[actor.role]?.includes(targetUser.role)) {
    throw httpError(403, "You cannot mark attendance for this role");
  }
  if (!takesAttendance(targetUser)) {
    throw httpError(403, "Attendance is not switched on for this member");
  }
  if (actor.role === "teacher" && String(targetUser.assignedTeacher) !== String(actor._id)) {
    throw httpError(403, "You can only mark attendance for your assigned students");
  }
  if (actor.role === "manager" && targetUser.managerId && String(targetUser.managerId) !== String(actor._id)) {
    throw httpError(403, "This employee is managed by someone else");
  }
}

async function recordHistory(record, newStatus, editorId, reason) {
  await AttendanceHistory.create({
    attendanceId: record._id,
    userId: record.userId,
    organizationId: record.organizationId,
    editedBy: editorId || null,
    previousStatus: record.status,
    newStatus,
    reason,
    editedAt: new Date(),
  });
}

// An explicit, authorized status change; always audited.
async function applyManualStatus(record, newStatus, editor) {
  if (record.status !== newStatus) {
    await recordHistory(record, newStatus, editor._id, `Manual change by ${editor.role}`);
  }
  record.status = newStatus;
  record.markedBy = editor._id;
  await record.save();
}

const policyFilter = (targetPolicyId) => ({ policyId: targetPolicyId || null });

router.post("/mark", asyncHandler(async (req, res) => {
  const { policyId, latitude, longitude } = req.body;
  const { policies, org } = await loadMarkContext(req.user.organizationId);
  assertLocationAllowed(req.user, org, latitude, longitude, "mark attendance");

  const { record, created } = await checkIn({ user: req.user, policies, org, policyId, source: "app" });
  return res.status(created ? 201 : 200).json(record);
}));

function validateManualStatus(status) {
  const value = status || "present";
  if (!MANUAL_STATUSES.includes(value)) throw httpError(400, `status must be one of: ${MANUAL_STATUSES.join(", ")}`);
  return value;
}

// Shared by mark-for-user and mark-bulk: today's date/time and the target policy.
async function manualMarkContext(req, requestedPolicyId, status) {
  const { organizationId: orgId } = req.user;
  const policies = await AttendancePolicy.find({ organizationId: orgId, isActive: true });
  assertAttendanceEnabled(policies);

  const firstPolicy = policies[0];
  const { dateStr: today, timeStr: currentTime } = nowInPolicyZone(firstPolicy);

  if (status === "absent" && firstPolicy?.startTime && currentTime < firstPolicy.startTime) {
    throw httpError(400, "Cannot mark absent before session start time");
  }

  let targetPolicyId = null;
  if (requestedPolicyId) {
    if (!isObjectId(String(requestedPolicyId)) || !policies.some((p) => p._id.toString() === String(requestedPolicyId))) {
      throw httpError(400, "Unknown attendance policy");
    }
    targetPolicyId = requestedPolicyId;
  } else if (policies.length > 0) {
    targetPolicyId = findMatchingPolicy(policies, currentTime)?._id || null;
  }
  return { today, currentTime, targetPolicyId };
}

async function markOne(req, targetUser, status, ctx) {
  const { today, currentTime, targetPolicyId } = ctx;
  const orgId = req.user.organizationId;
  const existing = await Attendance.findOne({ userId: targetUser._id, date: today, ...policyFilter(targetPolicyId) });

  if (existing) {
    await applyManualStatus(existing, status, req.user);
    return { record: existing, created: false };
  }
  const record = await Attendance.create({
    userId: targetUser._id,
    organizationId: orgId,
    policyId: targetPolicyId,
    date: today,
    status,
    source: "manual",
    markedAt: new Date(),
    markedBy: req.user._id,
    checkInTime: currentTime,
  });
  await recordHistory({ _id: record._id, userId: record.userId, organizationId: record.organizationId, status: null }, status, req.user._id, `Marked by ${req.user.role}`);
  return { record, created: true };
}

router.post("/mark-for-user", asyncHandler(async (req, res) => {
  if (!STAFF_ROLES.includes(req.user.role)) return res.status(403).json({ message: "Access denied" });
  const { userId, policyId } = req.body;
  if (!userId || !isObjectId(String(userId))) return res.status(400).json({ message: "A valid userId is required" });
  const status = validateManualStatus(req.body.status);

  const targetUser = await User.findOne({ _id: userId, organizationId: req.user.organizationId });
  await assertCanActOn(req.user, targetUser);

  const ctx = await manualMarkContext(req, policyId, status);
  const { record, created } = await markOne(req, targetUser, status, ctx);
  const notification = await createAttendanceNotification(String(userId), String(req.user.organizationId), record.status, ctx.today, ctx.currentTime);
  return res.status(created ? 201 : 200).json({ ...record.toObject(), notification: notification || null });
}));

router.post("/mark-bulk", asyncHandler(async (req, res) => {
  if (!STAFF_ROLES.includes(req.user.role)) return res.status(403).json({ message: "Access denied" });
  const { userIds, policyId } = req.body;
  if (!Array.isArray(userIds) || userIds.length === 0 || userIds.length > 500 || userIds.some((id) => !isObjectId(String(id)))) {
    return res.status(400).json({ message: "userIds must be an array of 1-500 valid user ids" });
  }
  const status = validateManualStatus(req.body.status);
  const ctx = await manualMarkContext(req, policyId, status);

  const targets = await User.find({ _id: { $in: userIds }, organizationId: req.user.organizationId });
  const results = [];
  const notifications = [];
  const skipped = [];
  for (const targetUser of targets) {
    try {
      await assertCanActOn(req.user, targetUser);
    } catch {
      skipped.push(String(targetUser._id));
      continue;
    }
    const { record } = await markOne(req, targetUser, status, ctx);
    results.push(record);
    const notif = await createAttendanceNotification(String(targetUser._id), String(req.user.organizationId), status, ctx.today, ctx.currentTime);
    if (notif) notifications.push(notif);
  }
  return res.json({ marked: results.length, results, notifications, skipped });
}));

router.post("/checkout", asyncHandler(async (req, res) => {
  const policies = await AttendancePolicy.find({ organizationId: req.user.organizationId, isActive: true });
  const attendance = await checkOut({ user: req.user, policies, policyId: req.body.policyId, source: "app" });
  return res.json(attendance);
}));

router.get("/my", asyncHandler(async (req, res) => {
  const filter = { userId: req.user._id };
  const { month, year } = req.query;
  if (month && year) {
    const m = Number(month);
    const y = Number(year);
    if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2200) {
      return res.status(400).json({ message: "Invalid month or year" });
    }
    const { start, end } = monthRange(`${y}-${String(m).padStart(2, "0")}-01`);
    filter.date = { $gte: start, $lte: end };
  }
  const records = await Attendance.find(filter).populate("policyId", "name startTime endTime").sort({ date: -1 }).limit(500);
  return res.json(records);
}));

router.get("/today", asyncHandler(async (req, res) => {
  const policy = await AttendancePolicy.findOne({ organizationId: req.user.organizationId, isActive: true }).sort({ createdAt: 1 });
  const { dateStr: today } = nowInPolicyZone(policy);
  const attendance = await Attendance.find({ userId: req.user._id, date: today }).populate("policyId", "name startTime endTime");
  return res.json(attendance.length === 1 ? attendance[0] : attendance);
}));

router.get("/org", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (![...STAFF_ROLES, "superadmin"].includes(role)) return res.status(403).json({ message: "Access denied" });

  const { date, userId, roleFilter, policyId } = req.query;
  const filter = { organizationId };
  if (date) {
    if (!isValidDateString(date)) return res.status(400).json({ message: "date must be YYYY-MM-DD" });
    filter.date = date;
  }
  if (userId) {
    if (!isObjectId(String(userId))) return res.status(400).json({ message: "Invalid userId" });
    filter.userId = userId;
  }
  if (policyId) {
    if (!isObjectId(String(policyId))) return res.status(400).json({ message: "Invalid policyId" });
    filter.policyId = policyId;
  }

  // Teachers and managers see only the members they are responsible for.
  if (role === "teacher" || role === "manager") {
    const members = await User.find(teamMemberFilter(req.user)).select("_id");
    const memberIds = members.map((m) => String(m._id));
    if (filter.userId) {
      if (!memberIds.includes(String(filter.userId))) return res.json([]);
    } else {
      filter.userId = { $in: memberIds };
    }
  }

  let records = await Attendance.find(filter)
    .populate("userId", "firstName lastName username role")
    .populate("markedBy", "firstName lastName")
    .populate("policyId", "name startTime endTime")
    .sort({ date: -1 })
    .limit(200);

  if (roleFilter) records = records.filter((r) => r.userId?.role === roleFilter);
  return res.json(records);
}));

router.get("/daily-list", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (!STAFF_ROLES.includes(role)) return res.status(403).json({ message: "Access denied" });

  const { roleFilter, policyId } = req.query;
  if (roleFilter && !ALLOWED_TARGETS[role].includes(roleFilter)) {
    return res.status(403).json({ message: "Access denied to this role filter" });
  }

  const policies = await AttendancePolicy.find({ organizationId, isActive: true });
  const firstPolicy = policies[0];
  const { dateStr: today, timeStr: currentTime } = nowInPolicyZone(firstPolicy);

  const memberQuery = teamMemberFilter(req.user);
  if (roleFilter) memberQuery.role = roleFilter;
  else if (role === "org_admin") memberQuery.role = { $in: ALLOWED_TARGETS.org_admin };

  if (policyId) {
    const selectedPolicy = policies.find((p) => p._id.toString() === String(policyId));
    if (selectedPolicy && selectedPolicy.assignedMembers && selectedPolicy.assignedMembers.length > 0) {
      memberQuery._id = { $in: selectedPolicy.assignedMembers };
    }
  }

  const members = (await User.find(memberQuery).select("firstName lastName username role access toolAccess revokedAccess").sort({ firstName: 1 }))
    .filter(takesAttendance);

  const attendanceFilter = { organizationId, date: today, userId: { $in: members.map((m) => m._id) } };
  if (policyId && isObjectId(String(policyId))) attendanceFilter.policyId = policyId;
  const todayAttendance = await Attendance.find(attendanceFilter);
  const attendanceMap = new Map(todayAttendance.map((a) => [a.userId.toString(), a]));

  const list = members.map((m) => {
    const att = attendanceMap.get(m._id.toString());
    const beforeStart = firstPolicy?.startTime && currentTime < firstPolicy.startTime;
    return {
      _id: m._id,
      firstName: m.firstName,
      lastName: m.lastName,
      username: m.username,
      role: m.role,
      attendanceId: att?._id || null,
      status: att?.status === "absent" && beforeStart ? "not_marked" : (att?.status || "not_marked"),
      checkInTime: att?.checkInTime || null,
      checkOutTime: att?.checkOutTime || null,
      // How the latest check-in was made, else how the record was started.
      source: att?.sessions?.[att.sessions.length - 1]?.checkInSource || att?.source || null,
    };
  });

  return res.json({ date: today, members: list });
}));

router.put("/:id/approve", asyncHandler(async (req, res) => {
  if (!STAFF_ROLES.includes(req.user.role)) return res.status(403).json({ message: "Access denied" });
  const { status } = req.body;
  if (!APPROVE_STATUSES.includes(status)) return res.status(400).json({ message: "Invalid status" });
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Record not found" });

  const attendance = await Attendance.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!attendance) return res.status(404).json({ message: "Record not found" });

  const targetUser = await User.findOne({ _id: attendance.userId, organizationId: req.user.organizationId });
  await assertCanActOn(req.user, targetUser);

  await applyManualStatus(attendance, status, req.user);

  const policy = await AttendancePolicy.findOne({ organizationId: req.user.organizationId, isActive: true }).sort({ createdAt: 1 });
  const { timeStr } = nowInPolicyZone(policy);
  const notification = await createAttendanceNotification(
    attendance.userId.toString(), attendance.organizationId.toString(), status, attendance.date, timeStr
  );
  return res.json({ ...attendance.toObject(), notification: notification || null });
}));

router.get("/stats", asyncHandler(async (req, res) => {
  // Own stats by default; another user's only for staff acting on their own team.
  let userId = req.user._id;
  if (req.query.userId && String(req.query.userId) !== String(req.user._id)) {
    if (!STAFF_ROLES.includes(req.user.role)) return res.status(403).json({ message: "Access denied" });
    if (!isObjectId(String(req.query.userId))) return res.status(400).json({ message: "Invalid userId" });
    const target = await User.findOne({ _id: req.query.userId, organizationId: req.user.organizationId });
    await assertCanActOn(req.user, target);
    userId = req.query.userId;
  }

  const policy = await AttendancePolicy.findOne({ organizationId: req.user.organizationId, isActive: true }).sort({ createdAt: 1 });
  const { dateStr: today } = nowInPolicyZone(policy);
  const { start, end } = monthRange(today);

  const records = await Attendance.find({ userId, date: { $gte: start, $lte: end } });
  const count = (status) => records.filter((r) => r.status === status).length;
  const stats = {
    total: records.length,
    present: count("present"),
    absent: count("absent"),
    late: count("late"),
    pending: count("pending"),
    percentage: 0,
  };
  const workingDays = records.filter((r) => r.status !== "pending").length || 1;
  stats.percentage = Math.round((stats.present / workingDays) * 100);
  return res.json(stats);
}));

router.get("/org-stats", asyncHandler(async (req, res) => {
  const orgId = req.user.organizationId;
  if ((!orgId && req.user.role !== "superadmin") || req.user.role === "student") return res.status(403).json({ message: "Access denied" });

  // Only a superadmin may request another org's stats.
  let targetOrgId = orgId;
  if (req.user.role === "superadmin" && req.query.organizationId) {
    if (!isObjectId(String(req.query.organizationId))) return res.status(400).json({ message: "Invalid organizationId" });
    targetOrgId = req.query.organizationId;
  }
  if (!targetOrgId) return res.status(400).json({ message: "organizationId is required" });

  const policy = await AttendancePolicy.findOne({ organizationId: targetOrgId, isActive: true }).sort({ createdAt: 1 });
  const { dateStr: today } = nowInPolicyZone(policy);

  const totalUsers = await User.countDocuments({ organizationId: targetOrgId, isActive: true, role: { $ne: "org_admin" } });
  const todayRecords = await Attendance.find({ organizationId: targetOrgId, date: today });
  const count = (status) => todayRecords.filter((r) => r.status === status).length;
  const markedUsers = new Set(todayRecords.map((r) => String(r.userId))).size;

  return res.json({
    totalUsers,
    presentToday: count("present"),
    absentToday: count("absent"),
    lateToday: count("late"),
    pendingToday: count("pending"),
    notMarkedToday: Math.max(0, totalUsers - markedUsers),
  });
}));

// Only an org admin deletes an attendance record (to correct a mistake). The person can then be
// marked again for that day. The audit log keeps whose record it was, the day and its status.
router.delete("/:id", asyncHandler(async (req, res) => {
  if (req.user.role !== "org_admin") return res.status(403).json({ message: "Only an admin can delete attendance records" });
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Record not found" });
  const attendance = await Attendance.findOneAndDelete({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!attendance) return res.status(404).json({ message: "Record not found" });
  await logActivity(req.user._id, req.user.organizationId, "attendance_deleted", `user ${attendance.userId}: ${attendance.date} (${attendance.status})`, req.ip);
  return res.json({ message: "Attendance record deleted" });
}));

module.exports = router;
