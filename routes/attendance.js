const express = require("express");
const { alignPolicyZones } = require("../utils/orgTime");
const Attendance = require("../models/Attendance");
const AttendanceHistory = require("../models/AttendanceHistory");
const AttendancePolicy = require("../models/AttendancePolicy");
const User = require("../models/User");
const Batch = require("../models/Batch");
const { teacherStudentIds } = require("../utils/academy/progress");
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

// "Student Attendance" lets someone who is not the students' teacher mark any student: managers and
// Member or Employee accounts. Teachers mark the students of their batches and the ones assigned to them.
const marksAllStudents = (user) => ["manager", "employee", "member"].includes(user.role) && can(user, "studentAttendance");
const isMarker = (user) => STAFF_ROLES.includes(user.role) || marksAllStudents(user);
const targetsOf = (user) => [...(ALLOWED_TARGETS[user.role] || []), ...(marksAllStudents(user) ? ["student"] : [])];

// `roleFilter` from a query: one role, or several separated by commas ("employee,member").
const roleList = (roleFilter) => (roleFilter ? String(roleFilter).split(",").filter(Boolean) : []);

// The people whose attendance this person handles, as a filter; `roles` narrows it to those roles.
async function attendanceMembers(user, roles = []) {
  if (user.role === "org_admin") {
    return { ...(await teamMemberFilter(user)), role: { $in: roles.length ? roles : ALLOWED_TARGETS.org_admin } };
  }
  const base = { organizationId: user.organizationId, isActive: true };
  const groups = [];
  if (user.role === "teacher") groups.push({ role: "student", _id: { $in: await teacherStudentIds(user) } });
  if (user.role === "manager") groups.push({ role: "employee", managerId: { $in: [user._id, null] } });
  if (marksAllStudents(user)) groups.push({ role: "student" });
  const wanted = groups.filter((g) => !roles.length || roles.includes(g.role));
  if (!wanted.length) return { ...base, _id: null };
  return wanted.length === 1 ? { ...base, ...wanted[0] } : { ...base, $or: wanted };
}

// Students narrowed to one batch or one course. Null when neither was asked for.
async function batchStudentIds(user, { batchId, courseId }) {
  if (!batchId && !courseId) return null;
  if ((batchId && !isObjectId(String(batchId))) || (courseId && !isObjectId(String(courseId)))) throw httpError(400, "Invalid batch or course");
  const filter = { organizationId: user.organizationId, isActive: true };
  if (batchId) filter._id = String(batchId);
  if (courseId) filter.courseId = String(courseId);
  if (user.role === "teacher") filter.teacherId = user._id;
  return Batch.find(filter).distinct("students");
}

// A Member account takes part in attendance only when its admin ticked the Attendance switch.
const takesAttendance = (person) => person.role !== "member" || can(person, "attendance");

async function assertCanActOn(actor, targetUser) {
  if (!targetUser || String(targetUser.organizationId) !== String(actor.organizationId)) {
    throw httpError(403, "User not in your organization");
  }
  if (!targetsOf(actor).includes(targetUser.role)) {
    throw httpError(403, "You cannot mark attendance for this role");
  }
  if (!takesAttendance(targetUser)) {
    throw httpError(403, "Attendance is not switched on for this member");
  }
  if (actor.role === "teacher" && String(targetUser.assignedTeacher) !== String(actor._id)
    && !(await Batch.exists({ organizationId: actor.organizationId, teacherId: actor._id, isActive: true, students: targetUser._id }))) {
    throw httpError(403, "You can only mark attendance for students in your batches or assigned to you");
  }
  if (actor.role === "manager" && targetUser.role === "employee" && targetUser.managerId && String(targetUser.managerId) !== String(actor._id)) {
    throw httpError(403, "This employee is managed by someone else");
  }
}

async function recordHistory(record, newStatus, editorId, reason, batchId) {
  await AttendanceHistory.create({
    attendanceId: record._id,
    userId: record.userId,
    organizationId: record.organizationId,
    editedBy: editorId || null,
    previousStatus: record.status,
    newStatus,
    reason,
    date: record.date || "",
    batchId: batchId && isObjectId(String(batchId)) ? String(batchId) : null,
    editedAt: new Date(),
  });
}

// An explicit, authorized status change; always audited.
async function applyManualStatus(record, newStatus, editor, batchId) {
  if (record.status !== newStatus) {
    await recordHistory(record, newStatus, editor._id, `Manual change by ${editor.role}`, batchId);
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
  await alignPolicyZones(orgId);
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
    await applyManualStatus(existing, status, req.user, req.body.batchId);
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
  await recordHistory({ _id: record._id, userId: record.userId, organizationId: record.organizationId, date: today, status: null }, status, req.user._id, `Marked by ${req.user.role}`, req.body.batchId);
  return { record, created: true };
}

router.post("/mark-for-user", asyncHandler(async (req, res) => {
  if (!isMarker(req.user)) return res.status(403).json({ message: "Access denied" });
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
  if (!isMarker(req.user)) return res.status(403).json({ message: "Access denied" });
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
  const { month, year, from, to } = req.query;
  // Optional from/to (YYYY-MM-DD), for the dashboard's history; month/year still work as before.
  if (from || to) {
    if ((from && !isValidDateString(from)) || (to && !isValidDateString(to)) || (from && to && to < from)) {
      return res.status(400).json({ message: "from and to must be YYYY-MM-DD dates, to on or after from" });
    }
    filter.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  }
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

// Corrections and staff changes to the signed-in person's own attendance: read-only, their own only.
router.get("/my/corrections", asyncHandler(async (req, res) => {
  const { from, to } = req.query;
  if ((from && !isValidDateString(from)) || (to && !isValidDateString(to))) return res.status(400).json({ message: "from and to must be YYYY-MM-DD" });
  const date = from || to ? { date: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {};
  const rows = await AttendanceHistory.find({ userId: req.user._id, ...date })
    .populate("editedBy", "firstName lastName role").sort({ editedAt: -1 }).limit(200).lean();
  return res.json(rows.map((h) => ({
    _id: h._id, date: h.date, previousStatus: h.previousStatus || null, newStatus: h.newStatus, reason: h.reason, editedAt: h.editedAt,
    by: h.editedBy ? `${h.editedBy.firstName} ${h.editedBy.lastName}`.trim() : "System", byRole: h.editedBy?.role || "",
  })));
}));

router.get("/today", asyncHandler(async (req, res) => {
  const policy = await AttendancePolicy.findOne({ organizationId: req.user.organizationId, isActive: true }).sort({ createdAt: 1 });
  const { dateStr: today } = nowInPolicyZone(policy);
  const attendance = await Attendance.find({ userId: req.user._id, date: today }).populate("policyId", "name startTime endTime");
  return res.json(attendance.length === 1 ? attendance[0] : attendance);
}));

router.get("/org", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (!isMarker(req.user) && role !== "superadmin") return res.status(403).json({ message: "Access denied" });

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

  // Everyone but the admin sees only the people whose attendance they handle.
  const inBatch = await batchStudentIds(req.user, req.query);
  if (role !== "org_admin" && role !== "superadmin") {
    const memberIds = (await User.find(await attendanceMembers(req.user)).distinct("_id")).map(String);
    if (filter.userId) {
      if (!memberIds.includes(String(filter.userId))) return res.json([]);
    } else {
      filter.userId = { $in: memberIds };
    }
  }

  if (inBatch) {
    const allowed = new Set(inBatch.map(String));
    const current = filter.userId?.$in ? filter.userId.$in : filter.userId ? [String(filter.userId)] : [...allowed];
    filter.userId = { $in: current.filter((id) => allowed.has(String(id))) };
  }

  let records = await Attendance.find(filter)
    .populate("userId", "firstName lastName username role")
    .populate("markedBy", "firstName lastName")
    .populate("policyId", "name startTime endTime")
    .sort({ date: -1 })
    .limit(200);

  const roles = roleList(roleFilter);
  if (roles.length) records = records.filter((r) => roles.includes(r.userId?.role));
  return res.json(records);
}));

router.get("/daily-list", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (!isMarker(req.user)) return res.status(403).json({ message: "Access denied" });

  const { roleFilter, policyId } = req.query;
  const roles = roleList(roleFilter);
  if (roles.some((r) => !targetsOf(req.user).includes(r))) {
    return res.status(403).json({ message: "Access denied to this role filter" });
  }

  await alignPolicyZones(organizationId);
  const policies = await AttendancePolicy.find({ organizationId, isActive: true });
  const firstPolicy = policies[0];
  const { dateStr: today, timeStr: currentTime } = nowInPolicyZone(firstPolicy);

  const memberQuery = await attendanceMembers(req.user, roles);
  // Students by batch or course. The batches offered are the ones this person works with.
  const inBatch = roleFilter === "student" ? await batchStudentIds(req.user, req.query) : null;
  if (inBatch) memberQuery.$and = [{ _id: { $in: inBatch } }];
  const batches = roleFilter === "student"
    ? await Batch.find({ organizationId, isActive: true, ...(role === "teacher" ? { teacherId: req.user._id } : {}) })
      .select("batchName courseId").populate("courseId", "title").sort({ batchName: 1 }).limit(500).lean()
    : [];

  if (policyId) {
    const selectedPolicy = policies.find((p) => p._id.toString() === String(policyId));
    if (selectedPolicy && selectedPolicy.assignedMembers && selectedPolicy.assignedMembers.length > 0) {
      memberQuery.$and = [...(memberQuery.$and || []), { _id: { $in: selectedPolicy.assignedMembers } }];
    }
  }

  const members = (await User.find(memberQuery).select("firstName lastName username role access toolAccess revokedAccess shift").sort({ firstName: 1 }).lean())
    .filter(takesAttendance);

  const attendanceFilter = { organizationId, date: today, userId: { $in: members.map((m) => m._id) } };
  if (policyId && isObjectId(String(policyId))) attendanceFilter.policyId = policyId;
  const todayAttendance = await Attendance.find(attendanceFilter).select("userId status checkInTime checkOutTime source sessions.checkInSource").lean();
  const attendanceMap = new Map(todayAttendance.map((a) => [a.userId.toString(), a]));

  const list = members.map((m) => {
    const att = attendanceMap.get(m._id.toString());
    const start = m.shift?.startTime || firstPolicy?.startTime;
    const beforeStart = start && currentTime < start;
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

  // Counts for the summary cards: the same people, date and filters as the list. Pending and
  // not-marked people count only in the total, so they are never taken as present, late or absent.
  const tally = (status) => list.filter((m) => m.status === status).length;
  const summary = { present: tally("present"), late: tally("late"), absent: tally("absent"), total: list.length, percentage: 0 };
  if (summary.total) summary.percentage = Math.round(((summary.present + summary.late) / summary.total) * 100);

  return res.json({
    date: today,
    summary,
    members: list,
    batches: batches.map((b) => ({ _id: b._id, batchName: b.batchName, courseId: b.courseId?._id || null, course: b.courseId?.title || "" })),
  });
}));

// Who marked or changed one person's attendance, newest first: the audit trail behind each record.
router.get("/history", asyncHandler(async (req, res) => {
  if (!isMarker(req.user)) return res.status(403).json({ message: "Access denied" });
  const { userId, date } = req.query;
  if (!isObjectId(String(userId ?? ""))) return res.status(400).json({ message: "A valid userId is required" });
  if (date && !isValidDateString(date)) return res.status(400).json({ message: "date must be YYYY-MM-DD" });
  const targetUser = await User.findOne({ _id: String(userId), organizationId: req.user.organizationId });
  await assertCanActOn(req.user, targetUser);
  const rows = await AttendanceHistory.find({ organizationId: req.user.organizationId, userId: targetUser._id, ...(date ? { date } : {}) })
    .populate("editedBy", "firstName lastName role").populate("batchId", "batchName").sort({ editedAt: -1 }).limit(200).lean();
  return res.json(rows.map((h) => ({
    _id: h._id, date: h.date, previousStatus: h.previousStatus || null, newStatus: h.newStatus, reason: h.reason, editedAt: h.editedAt,
    by: h.editedBy ? `${h.editedBy.firstName} ${h.editedBy.lastName}`.trim() : "System", byRole: h.editedBy?.role || "", batch: h.batchId?.batchName || "",
  })));
}));

router.put("/:id/approve", asyncHandler(async (req, res) => {
  if (!isMarker(req.user)) return res.status(403).json({ message: "Access denied" });
  const { status } = req.body;
  if (!APPROVE_STATUSES.includes(status)) return res.status(400).json({ message: "Invalid status" });
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Record not found" });

  const attendance = await Attendance.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!attendance) return res.status(404).json({ message: "Record not found" });

  const targetUser = await User.findOne({ _id: attendance.userId, organizationId: req.user.organizationId });
  await assertCanActOn(req.user, targetUser);

  await applyManualStatus(attendance, status, req.user, req.body.batchId);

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
