const express = require("express");
const Organization = require("../models/Organization");
const User = require("../models/User");
const Attendance = require("../models/Attendance");
const Leave = require("../models/Leave");
const LeavePolicy = require("../models/LeavePolicy");
const AttendancePolicy = require("../models/AttendancePolicy");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidDateString, addDays } = require("../utils/dates");
const { getOrgToday } = require("../utils/orgTime");
const { nowInPolicyZone } = require("../utils/attendanceActions");
const { teamMemberFilter } = require("../utils/team");
const { periodRange, normalizePeriod, memberAttendanceStats } = require("../utils/attendanceStats");
const { balanceFor, yearLeavesFilter } = require("../utils/leaveBalance");
const { requireAcademy } = require("../utils/academy/access");
const { academyOverview } = require("../utils/academy/overview");
const { teachingSummary } = require("../utils/academy/teaching");
const { effectiveTimes } = require("../utils/memberShift");

const router = express.Router();
router.use(authMiddleware);

const MEMBER_FIELDS = "firstName lastName username role";
const DEFAULT_YEARLY_LEAVES = 24;

const memberView = (m, extra = {}) => ({
  _id: m._id, firstName: m.firstName, lastName: m.lastName, username: m.username, role: m.role, ...extra,
});

function requireOrg(req) {
  if (!req.user.organizationId) throw httpError(400, "No organization assigned");
  return req.user.organizationId;
}

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Minutes worked across a day's sessions; an open session counts up to `now` (overnight ones too,
// since sessions hold real instants).
const workedMinutes = (sessions, now) => Math.round(sessions.reduce((sum, s) => (s.checkIn ? sum + Math.max(0, (s.checkOut || now) - s.checkIn) : sum), 0) / 60000);

function dayLabel(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return `${DAY_LABELS[d.getUTCDay()]}, ${MONTH_LABELS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

router.get("/superadmin", ...roleMiddleware("superadmin"), asyncHandler(async (req, res) => {
  const [totalOrgs, activeOrgs, totalUsers, academies, companies, recentOrgs] = await Promise.all([
    Organization.countDocuments(),
    Organization.countDocuments({ isActive: true }),
    User.countDocuments({ role: { $ne: "superadmin" } }),
    Organization.countDocuments({ type: "academy" }),
    Organization.countDocuments({ type: "company" }),
    Organization.find().sort({ createdAt: -1 }).limit(5).populate("createdBy", "firstName lastName"),
  ]);
  return res.json({ totalOrgs, activeOrgs, totalUsers, academies, companies, recentOrgs });
}));

router.get("/org", ...roleMiddleware("org_admin", "manager", "teacher"), asyncHandler(async (req, res) => {
  const orgId = requireOrg(req);
  const period = normalizePeriod(req.query.period);
  const today = await getOrgToday(orgId);
  const { start, end } = periodRange(period, today);

  // Teachers and managers see only the members they are responsible for.
  const allMembers = await User.find(await teamMemberFilter(req.user)).select(MEMBER_FIELDS);
  // ?role=student narrows every figure to that role; the role breakdown always covers everyone.
  const members = req.query.role ? allMembers.filter((m) => m.role === String(req.query.role)) : allMembers;
  let memberIds = members.map((m) => m._id);

  if (req.query.memberId) {
    if (!isObjectId(String(req.query.memberId))) return res.status(400).json({ message: "Invalid memberId" });
    if (!memberIds.some((id) => String(id) === String(req.query.memberId))) {
      return res.status(403).json({ message: "Member not in your scope" });
    }
    memberIds = [req.query.memberId];
  }

  const [{ stats, byDay, workingDays }, pendingLeaves, org, roleBreakdown] = await Promise.all([
    memberAttendanceStats({ organizationId: orgId, memberIds, start, end, today }),
    Leave.countDocuments({ organizationId: orgId, status: "pending", userId: { $in: members.map((m) => m._id) } }),
    Organization.findById(orgId),
    User.aggregate([
      { $match: { _id: { $in: allMembers.map((m) => m._id) } } },
      { $group: { _id: "$role", count: { $sum: 1 } } },
    ]),
  ]);

  const totals = { present: 0, late: 0, halfDay: 0, pending: 0, absent: 0 };
  for (const s of stats.values()) for (const k of Object.keys(totals)) totals[k] += s[k];

  const chartData = [];
  if (period === "yearly") {
    for (let m = 0; m < 12; m++) {
      const prefix = `${start.slice(0, 4)}-${String(m + 1).padStart(2, "0")}`;
      const row = { day: MONTH_LABELS[m], present: 0, late: 0, absent: 0 };
      for (const [date, b] of byDay) {
        if (!date.startsWith(prefix)) continue;
        row.present += b.present;
        row.late += b.late;
        row.absent += b.absent;
      }
      chartData.push(row);
    }
  } else {
    const days = Math.min(Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1, 31);
    for (let i = 0; i < days; i++) {
      const date = addDays(start, i);
      const b = byDay.get(date);
      chartData.push({ date, day: dayLabel(date), present: b?.present || 0, absent: b?.absent || 0, late: b?.late || 0 });
    }
  }

  return res.json({
    totalMembers: members.length,
    presentCount: totals.present + totals.late + totals.halfDay,
    absentCount: totals.absent,
    lateCount: totals.late,
    pendingCount: totals.pending,
    pendingLeaves,
    organization: org,
    roleBreakdown,
    chartData,
    period,
    startDate: start,
    endDate: end,
    workingDays: workingDays.length,
    allMembers,
  });
}));

// Academy section of the admin dashboard (only for academies with Lectures switched on).
router.get("/academy", ...roleMiddleware("org_admin", "manager"), requireAcademy("lectures"), asyncHandler(async (req, res) => {
  const orgId = requireOrg(req);
  res.json(await academyOverview(orgId, await getOrgToday(orgId)));
}));

// Lectures for the staff dashboard (each person's own, as on the Lectures page). Teachers also get
// the academy overview narrowed to their own batches; admins and managers read it from /academy.
router.get("/teaching", ...roleMiddleware("org_admin", "manager", "teacher"), requireAcademy("lectures"), asyncHandler(async (req, res) => {
  const orgId = requireOrg(req);
  const today = await getOrgToday(orgId);
  const [lectures, overview] = await Promise.all([
    teachingSummary(req.user, today),
    req.user.role === "teacher" ? academyOverview(orgId, today, { teacherId: req.user._id }) : null,
  ]);
  res.json({ ...lectures, overview });
}));

router.get("/org/drilldown", ...roleMiddleware("org_admin", "manager", "teacher"), asyncHandler(async (req, res) => {
  const orgId = requireOrg(req);
  const { type } = req.query;
  const today = await getOrgToday(orgId);
  const startDate = req.query.startDate ? String(req.query.startDate) : today;
  const endDate = req.query.endDate ? String(req.query.endDate) : startDate;
  if (!isValidDateString(startDate) || !isValidDateString(endDate) || endDate < startDate) {
    return res.status(400).json({ message: "startDate and endDate must be valid YYYY-MM-DD dates with end on or after start" });
  }
  if (Date.parse(endDate) - Date.parse(startDate) > 366 * 86400000) {
    return res.status(400).json({ message: "Date range cannot exceed one year" });
  }

  const members = (await User.find(await teamMemberFilter(req.user)).select(MEMBER_FIELDS))
    .filter((m) => !req.query.role || m.role === String(req.query.role));
  const memberIds = members.map((m) => m._id);
  const base = { type, startDate, endDate };

  if (type === "pending_leaves") {
    const leaves = await Leave.find({ organizationId: orgId, status: "pending", userId: { $in: memberIds } })
      .populate("userId", MEMBER_FIELDS)
      .sort({ createdAt: -1 })
      .limit(500);
    return res.json({ type, count: leaves.length, leaves });
  }

  if (["present", "late", "pending"].includes(type)) {
    const records = await Attendance.find({
      organizationId: orgId, userId: { $in: memberIds }, date: { $gte: startDate, $lte: endDate }, status: type,
    }).populate("userId", MEMBER_FIELDS).sort({ date: 1 }).limit(5000);

    let list = records.filter((r) => r.userId).map((r) => ({
      _id: r.userId._id,
      firstName: r.userId.firstName,
      lastName: r.userId.lastName,
      username: r.userId.username,
      role: r.userId.role,
      ...(type === "pending" ? { attendanceId: r._id } : { checkInTime: r.checkInTime }),
      date: r.date,
      status: type,
    }));
    if (startDate !== endDate) {
      list = Array.from(new Map(list.map((m) => [String(m._id), m])).values());
    }
    return res.json({ ...base, count: list.length, members: list });
  }

  if (type === "absent" || type === "total") {
    const { stats } = await memberAttendanceStats({ organizationId: orgId, memberIds, start: startDate, end: endDate, today });
    const attended = (s) => s.present + s.late + s.halfDay > 0;
    if (type === "absent") {
      const list = members
        .filter((m) => {
          const s = stats.get(String(m._id));
          return s.absent > 0 && (startDate === endDate || !attended(s));
        })
        .map((m) => memberView(m, { status: "absent" }));
      return res.json({ ...base, count: list.length, members: list });
    }
    const list = members.map((m) => {
      const s = stats.get(String(m._id));
      const status = attended(s) ? "present" : (s.leave > 0 && s.absent === 0 ? "leave" : "absent");
      return memberView(m, { status });
    });
    return res.json({ ...base, count: list.length, members: list });
  }

  return res.status(400).json({ message: "Invalid drilldown type" });
}));

router.get("/personal", asyncHandler(async (req, res) => {
  const { _id: userId, organizationId } = req.user;
  const period = normalizePeriod(req.query.period);
  const today = await getOrgToday(organizationId);
  const { start, end } = periodRange(period === "daily" ? "monthly" : period, today);
  const year = today.slice(0, 4);

  const weekStart = addDays(today, -6);
  // Today's attendance is dated the way check-in dates it: in the first active policy's time zone.
  const firstPolicy = organizationId ? await AttendancePolicy.findOne({ organizationId, isActive: true }).sort({ createdAt: 1 }).lean() : null;
  const attendanceToday = nowInPolicyZone(firstPolicy).dateStr;
  const [periodRecords, todayRecord, yearLeaves, policies, recent] = await Promise.all([
    Attendance.find({ userId, date: { $gte: start, $lte: end } }),
    Attendance.findOne({ userId, date: attendanceToday }).sort({ updatedAt: -1 }).populate("policyId", "name startTime endTime"),
    Leave.find({ userId, ...yearLeavesFilter(Number(year)) }).lean(),
    organizationId ? LeavePolicy.find({ organizationId, isActive: true }).lean() : [],
    Attendance.find({ userId, date: { $gte: weekStart, $lte: today } }),
  ]);

  const weeklyData = [];
  for (let i = 6; i >= 0; i--) {
    const date = addDays(today, -i);
    const record = recent.find((r) => r.date === date);
    weeklyData.push({ date, day: DAY_LABELS[new Date(`${date}T00:00:00Z`).getUTCDay()], status: record?.status || "none" });
  }

  // The person's policies decide the allowance; with none set, the long-standing default applies.
  const balance = balanceFor(policies, yearLeaves, userId, Number(year));
  const totalLeaves = balance.hasAllowance ? balance.allowance : DEFAULT_YEARLY_LEAVES;
  const used = balance.taken;
  const pending = balance.pending;

  const sessions = todayRecord?.sessions || [];
  const lastSession = sessions.length > 0 ? sessions[sessions.length - 1] : null;
  const hasActiveSession = !!(lastSession?.checkIn && !lastSession?.checkOut);
  const policy = todayRecord?.policyId || null;
  // The member's own shift times where set, else the session's.
  const times = policy ? effectiveTimes(policy, req.user) : null;

  return res.json({
    todayStatus: todayRecord?.status || "not_marked",
    todayCheckIn: todayRecord?.checkInTime || null,
    todayCheckOut: todayRecord?.checkOutTime || null,
    hasActiveSession,
    todaySessions: sessions.map((s) => ({ checkIn: s.checkIn, checkOut: s.checkOut || null, checkInSource: s.checkInSource || null, checkOutSource: s.checkOutSource || null })),
    todayWorkedMinutes: workedMinutes(sessions, new Date()),
    todaySource: todayRecord?.source || null,
    todayPolicy: policy ? { name: policy.name, startTime: times.startTime, endTime: times.endTime } : null,
    // Left before the session's end time, by the last check-out of the day.
    todayEarlyDeparture: !!(todayRecord && !hasActiveSession && todayRecord.checkOutTime && times?.endTime && todayRecord.checkOutTime < times.endTime),
    periodStats: {
      present: periodRecords.filter((r) => r.status === "present").length,
      absent: periodRecords.filter((r) => r.status === "absent").length,
      late: periodRecords.filter((r) => r.status === "late").length,
      total: periodRecords.length,
    },
    leaveBalance: { total: totalLeaves, used, pending, remaining: Math.max(0, totalLeaves - used) },
    weeklyData,
    period,
    startDate: start,
    endDate: end,
  });
}));

module.exports = router;
