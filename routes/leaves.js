const express = require("express");
const Leave = require("../models/Leave");
const LeavePolicy = require("../models/LeavePolicy");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { LEAVE_TYPES, HALF_DAY_PERIODS } = require("../utils/leave");
const Organization = require("../models/Organization");
const { isValidDateString, daysInclusive, monthKey, yearKey, addDays } = require("../utils/dates");
const { isObjectId, httpError } = require("../utils/identity");
const { logActivity } = require("../utils/activityLogger");
const { getOrgToday } = require("../utils/orgTime");
const { policyFor, typeBalance, daysInYear, balanceFor, yearLeavesFilter } = require("../utils/leaveBalance");
const { teamStatus } = require("../utils/teamStatus");
const { can } = require("../utils/permissions");
const { teacherStudentIds } = require("../utils/academy/progress");

const router = express.Router();

router.use(authMiddleware);

// The Leave Requests permissions (utils/permissions.js). Org admins hold all of them.
const L = {
  viewOwn: "leavesViewOwn", create: "leavesCreate", editOwn: "leavesEditOwn", cancelOwn: "leavesCancelOwn",
  viewAll: "leavesViewAll", approve: "leavesApprove", reject: "leavesReject", manage: "leavesManage",
};
const may = (user, name) => can(user, L[name]);
const ASK = { viewOwn: "View Own Requests", create: "Submit Leave Requests", editOwn: "Edit Own Pending Requests", cancelOwn: "Cancel Own Requests", approve: "Approve Leave Requests", reject: "Reject Leave Requests", manage: "Manage Leave Requests" };
const need = (user, name) => {
  if (!may(user, name)) throw httpError(403, `Ask your admin for ${ASK[name]}`);
};
const reviews = (user) => ["viewAll", "approve", "reject", "manage"].some((name) => may(user, name));

// Whose requests this person reviews, decides and manages: null for everyone (admins, View All),
// otherwise their team: a manager's employees, a teacher's students (batches taught and assigned).
async function reviewScope(user) {
  if (user.role === "org_admin" || may(user, "viewAll")) return null;
  if (user.role === "manager") return User.find({ organizationId: user.organizationId, role: "employee" }).distinct("_id");
  if (user.role === "teacher") return teacherStudentIds(user);
  return [];
}
const inScope = (scope, id) => scope === null || scope.some((s) => String(s) === String(id));

const leaveDays = (leave) => (leave.isHalfDay ? 0.5 : daysInclusive(leave.startDate, leave.endDate));
const overlaps = (a, b) => a.startDate <= b.endDate && b.startDate <= a.endDate;

// Enforces the policy that applies to this person for the leave type, and rejects
// requests that overlap an existing pending/approved leave of the same user.
async function assertLeaveAllowed(user, request, excludeId) {
  const days = leaveDays(request);
  const policies = await LeavePolicy.find({ organizationId: user.organizationId, leaveType: request.leaveType, isActive: true }).lean();
  const startYear = Number(yearKey(request.startDate));
  const policy = policyFor(policies, request.leaveType, user._id, startYear);

  if (policy) {
    if (request.isHalfDay && policy.halfDayAllowed === false) {
      throw httpError(400, "Half-day leave is not allowed for this leave type");
    }
    if (policy.maxConsecutiveDays > 0 && days > policy.maxConsecutiveDays) {
      throw httpError(400, `This leave type allows at most ${policy.maxConsecutiveDays} consecutive day(s)`);
    }
  }

  const existing = await Leave.find({ userId: user._id, status: { $in: ["pending", "approved"] }, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })
    .select("userId leaveType startDate endDate isHalfDay status").lean();

  const clash = existing.find((l) => overlaps(l, request));
  if (clash) throw httpError(409, `You already have a ${clash.status} leave request from ${clash.startDate} to ${clash.endDate}`);

  const sameType = existing.filter((l) => l.leaveType === request.leaveType);
  if (policy?.monthlyLimit > 0) {
    const used = sameType.filter((l) => monthKey(l.startDate) === monthKey(request.startDate)).reduce((sum, l) => sum + leaveDays(l), 0);
    if (used + days > policy.monthlyLimit) throw httpError(400, `Monthly limit of ${policy.monthlyLimit} day(s) for this leave type would be exceeded`);
  }
  // Pending and approved leave both hold allowance, so two requests can't together pass the limit.
  for (let year = startYear; year <= Number(yearKey(request.endDate)); year++) {
    const b = typeBalance(policies, sameType, request.leaveType, user._id, year);
    if (b.limited && b.taken + b.pending + daysInYear(request, year) > b.allowance + b.carried) {
      throw httpError(400, `Yearly allowance of ${b.allowance + b.carried} day(s) for this leave type in ${year} would be exceeded (${b.allowance + b.carried - b.taken - b.pending} left)`);
    }
  }
  return days;
}

// The fields of a leave request, checked. Used when one is raised and when an admin corrects one.
function leaveFields(body) {
  const { leaveType, startDate, endDate } = body;
  const reason = String(body.reason || "").trim();

  if (!LEAVE_TYPES.includes(leaveType)) throw httpError(400, "Invalid leave type");
  if (!isValidDateString(startDate) || !isValidDateString(endDate)) throw httpError(400, "Dates must be valid YYYY-MM-DD values");
  if (endDate < startDate) throw httpError(400, "End date cannot be before start date");
  if (!reason) throw httpError(400, "A reason is required");
  if (reason.length > 1000) throw httpError(400, "Reason must be 1000 characters or fewer");

  const isHalfDay = body.isHalfDay === true;
  let halfDayPeriod = "";
  if (isHalfDay) {
    if (startDate !== endDate) throw httpError(400, "A half-day leave must start and end on the same day");
    halfDayPeriod = body.halfDayPeriod || "morning";
    if (!HALF_DAY_PERIODS.includes(halfDayPeriod)) throw httpError(400, "halfDayPeriod must be morning or afternoon");
  }
  return { leaveType, startDate, endDate, reason, isHalfDay, halfDayPeriod };
}

router.post("/", asyncHandler(async (req, res) => {
  need(req.user, "create");
  const { leaveType, startDate, endDate, reason, isHalfDay, halfDayPeriod } = leaveFields(req.body);
  const request = { leaveType, startDate, endDate, isHalfDay };
  const days = await assertLeaveAllowed(req.user, request);

  const leave = await Leave.create({
    userId: req.user._id,
    organizationId: req.user.organizationId,
    leaveType, startDate, endDate, reason, isHalfDay, halfDayPeriod, days,
  });
  return res.status(201).json(leave);
}));

router.get("/my", asyncHandler(async (req, res) => {
  need(req.user, "viewOwn");
  const leaves = await Leave.find({ userId: req.user._id })
    .populate("reviewedBy", "firstName lastName")
    .sort({ createdAt: -1 });
  return res.json(leaves);
}));

// The requests this person reviews (reviewScope), plus their own. /team is the older path teachers used.
async function reviewList(req, res) {
  if (!reviews(req.user)) throw httpError(403, "Ask your admin for View All, Approve or Reject Leave Requests");
  const { organizationId, _id: userId } = req.user;
  const scope = await reviewScope(req.user);
  const filter = { organizationId, ...(scope ? { userId: { $in: [...scope, userId] } } : {}) };
  if (["pending", "approved", "rejected", "cancelled"].includes(req.query.status)) filter.status = req.query.status;
  const leaves = await Leave.find(filter)
    .populate("userId", "firstName lastName username role")
    .populate("reviewedBy", "firstName lastName")
    .sort({ createdAt: -1 })
    .limit(1000);
  res.json(leaves);
}
router.get("/org", asyncHandler(reviewList));
router.get("/team", asyncHandler(reviewList));

router.put("/:id/approve", asyncHandler(async (req, res) => {
  const { organizationId, _id: userId } = req.user;
  const { status } = req.body;
  if (!["approved", "rejected"].includes(status)) return res.status(400).json({ message: "Invalid status" });
  need(req.user, status === "approved" ? "approve" : "reject");
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Leave request not found" });

  const existing = await Leave.findOne({ _id: req.params.id, organizationId });
  if (!existing) return res.status(404).json({ message: "Leave request not found" });
  if (String(existing.userId) === String(userId)) return res.status(403).json({ message: "You cannot decide your own leave request" });
  if (!inScope(await reviewScope(req.user), existing.userId)) return res.status(403).json({ message: "You are not allowed to decide this leave request" });

  // Atomic: only a still-pending request can be decided, exactly once.
  const note = status === "rejected" ? String(req.body.rejectionReason || "").slice(0, 500) : "";
  const leave = await Leave.findOneAndUpdate(
    { _id: existing._id, organizationId, status: "pending" },
    { status, reviewedBy: userId, reviewNote: note },
    { new: true, runValidators: true }
  ).populate("userId", "firstName lastName");

  if (!leave) return res.status(409).json({ message: `This leave request has already been ${existing.status}` });
  return res.json(leave);
}));

// The person whose leave figures are asked for: oneself, or someone the caller supervises.
async function viewableUser(req) {
  const { role, organizationId, _id: currentUserId } = req.user;
  if (!req.query.userId || String(req.query.userId) === String(currentUserId)) return currentUserId;
  if (!isObjectId(String(req.query.userId))) throw httpError(400, "Invalid userId");
  const target = await User.findOne({ _id: req.query.userId, organizationId }).select("_id");
  if (!target) throw httpError(403, "Access denied");
  const allowed = role === "org_admin" || (reviews(req.user) && inScope(await reviewScope(req.user), target._id));
  if (!allowed) throw httpError(403, "You can only view stats for your own team");
  return target._id;
}

async function yearOf(req) {
  if (req.query.year === undefined) return Number((await getOrgToday(req.user.organizationId)).slice(0, 4));
  const year = Number(req.query.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw httpError(400, "Year must be between 2000 and 2100");
  return year;
}

const SHARED_FIELDS = "userId leaveType startDate endDate isHalfDay halfDayPeriod status";
const PERSON = "firstName lastName photoUrl";

// Approved leave in a date range (default: today and the next 30 days). Everyone sees everyone's
// when the organization switched Approved Leave Visibility on; otherwise only their own, and an
// admin sees all. Never the reason, the review note or anything else from the request.
router.get("/approved", asyncHandler(async (req, res) => {
  const { organizationId, _id: userId, role } = req.user;
  const from = req.query.from ?? await getOrgToday(organizationId);
  const to = req.query.to ?? addDays(from, 30);
  if (!isValidDateString(from) || !isValidDateString(to) || to < from) throw httpError(400, "Choose a valid date range");
  if (daysInclusive(from, to) > 366) throw httpError(400, "Choose at most a year");
  const org = await Organization.findById(organizationId).select("approvedLeaveVisible").lean();
  const visible = !!org?.approvedLeaveVisible;
  const everyone = visible || role === "org_admin";
  // Optional filters: one department, or one person (only among the people this viewer may see).
  let people = everyone ? null : [userId];
  if (req.query.departmentId) {
    if (!isObjectId(String(req.query.departmentId))) throw httpError(400, "Invalid department");
    const inDepartment = await User.find({ organizationId, departmentId: String(req.query.departmentId) }).distinct("_id");
    people = people ? people.filter((id) => inDepartment.some((d) => String(d) === String(id))) : inDepartment;
  }
  if (req.query.userId) {
    if (!isObjectId(String(req.query.userId))) throw httpError(400, "Invalid person");
    people = (people || [req.query.userId]).filter((id) => String(id) === String(req.query.userId));
  }
  const leaves = await Leave.find({ organizationId, status: "approved", startDate: { $lte: to }, endDate: { $gte: from }, ...(people ? { userId: { $in: people } } : {}) })
    .select(SHARED_FIELDS).populate("userId", PERSON).sort({ startDate: 1 }).limit(1000).lean();
  res.json({ visible, everyone, from, to, leaves });
}));

// Present, absent, on approved leave or on holiday, for one date. Filters: date, departmentId, userId.
router.get("/team-status", asyncHandler(async (req, res) => {
  res.json(await teamStatus(req.user, req.query));
}));

// One person's allowance, taken, pending and remaining days for a year, by leave type.
router.get("/balance", asyncHandler(async (req, res) => {
  const userId = await viewableUser(req);
  const year = await yearOf(req);
  const { organizationId } = req.user;
  const today = await getOrgToday(organizationId);
  const [policies, leaves, upcoming] = await Promise.all([
    LeavePolicy.find({ organizationId, isActive: true }).lean(),
    Leave.find({ organizationId, userId, ...yearLeavesFilter(year) }).select(SHARED_FIELDS).lean(),
    Leave.find({ organizationId, userId, status: "approved", endDate: { $gte: today } }).select(SHARED_FIELDS).sort({ startDate: 1 }).limit(20).lean(),
  ]);
  res.json({ ...balanceFor(policies, leaves, userId, year), upcoming });
}));

// The organization's leave for a year: per person, by type, who is off today and what is coming up.
// Admins see everyone; managers the employees they look after, and themselves.
router.get("/summary", asyncHandler(async (req, res) => {
  const { role, organizationId, _id: me } = req.user;
  if (!["org_admin", "manager"].includes(role) && !may(req.user, "viewAll")) throw httpError(403, "Access denied");
  const scope = await reviewScope(req.user);
  const year = await yearOf(req);
  const today = await getOrgToday(organizationId);
  const people = await User.find({
    organizationId, isActive: true,
    ...(scope ? { _id: { $in: [...scope, me] } } : { role: { $ne: "superadmin" } }),
  }).select(`${PERSON} role`).sort({ firstName: 1 }).limit(2000).lean();
  const ids = people.map((p) => p._id);
  const [policies, leaves, current] = await Promise.all([
    LeavePolicy.find({ organizationId, isActive: true }).lean(),
    Leave.find({ organizationId, userId: { $in: ids }, ...yearLeavesFilter(year) }).select(SHARED_FIELDS).lean(),
    Leave.find({ organizationId, userId: { $in: ids }, status: "approved", endDate: { $gte: today }, startDate: { $lte: addDays(today, 30) } })
      .select(SHARED_FIELDS).populate("userId", PERSON).sort({ startDate: 1 }).limit(200).lean(),
  ]);
  const rows = people.map((p) => {
    const b = balanceFor(policies, leaves, p._id, year);
    return { user: p, allowance: b.allowance, taken: b.taken, pending: b.pending, remaining: b.remaining, hasAllowance: b.hasAllowance };
  });
  const byType = {};
  for (const l of leaves) {
    const days = daysInYear(l, year);
    if (!days) continue;
    byType[l.leaveType] ??= { approved: 0, pending: 0 };
    byType[l.leaveType][l.status] += days;
  }
  res.json({
    year,
    approvedDays: rows.reduce((s, r) => s + r.taken, 0),
    pendingDays: rows.reduce((s, r) => s + r.pending, 0),
    onLeaveToday: current.filter((l) => l.startDate <= today),
    upcoming: current.filter((l) => l.startDate > today),
    byType,
    people: rows,
  });
}));

router.get("/stats", asyncHandler(async (req, res) => {
  const userId = await viewableUser(req);
  const year = new Date().getFullYear();
  const leaves = await Leave.find({ userId, startDate: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } });
  const approvedOf = (type) => leaves.filter((l) => l.leaveType === type && l.status === "approved").length;

  return res.json({
    total: leaves.length,
    approved: leaves.filter((l) => l.status === "approved").length,
    pending: leaves.filter((l) => l.status === "pending").length,
    rejected: leaves.filter((l) => l.status === "rejected").length,
    cancelled: leaves.filter((l) => l.status === "cancelled").length,
    byType: Object.fromEntries(LEAVE_TYPES.map((t) => [t, approvedOf(t)])),
  });
}));

// Withdraw a request. The person themselves: a pending one, or an approved one that hasn't started.
// An org admin revokes any pending or approved one. Cancelled leave uses no allowance.
router.put("/:id/cancel", asyncHandler(async (req, res) => {
  const { _id: userId, organizationId, role } = req.user;
  if (!isObjectId(req.params.id)) throw httpError(404, "Leave request not found");
  const leave = await Leave.findOne({ _id: req.params.id, organizationId });
  const own = leave && String(leave.userId) === String(userId);
  // Someone else's leave: Manage Leave Requests, within their scope. Their own: Cancel Own Requests.
  const manages = leave && !own && may(req.user, "manage") && inScope(await reviewScope(req.user), leave.userId);
  if (!leave || (!own && !manages)) throw httpError(404, "Leave request not found");
  if (own) need(req.user, "cancelOwn");
  if (!["pending", "approved"].includes(leave.status)) throw httpError(409, `This leave request is already ${leave.status}`);
  if (!manages && role !== "org_admin" && leave.status === "approved" && leave.startDate <= await getOrgToday(organizationId)) {
    throw httpError(400, "Leave that has started can only be revoked by an admin");
  }
  const done = await Leave.findOneAndUpdate(
    { _id: leave._id, organizationId, status: leave.status },
    { status: "cancelled", cancelledBy: userId, cancelledAt: new Date() },
    { new: true }
  );
  if (!done) throw httpError(409, "This leave request changed meanwhile; refresh and try again");
  await logActivity(userId, organizationId, own ? "leave_cancelled" : "leave_revoked", `${leave._id}: ${leave.leaveType} ${leave.startDate} to ${leave.endDate} (was ${leave.status})`, req.ip);
  res.json(done);
}));

// ---- Corrections ----
// Manage Leave Requests edits or deletes the requests in the person's scope; Edit Own Pending Requests
// lets someone change their own request until it is decided.
async function loadForChange(req, { allowOwn }) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Leave request not found");
  const leave = await Leave.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!leave) throw httpError(404, "Leave request not found");
  const own = String(leave.userId) === String(req.user._id);
  if (own && allowOwn && !may(req.user, "manage")) {
    need(req.user, "editOwn");
    if (leave.status !== "pending") throw httpError(409, `Only a pending request can be changed; this one is ${leave.status}`);
    return { leave, own };
  }
  need(req.user, "manage");
  if (!inScope(await reviewScope(req.user), leave.userId)) throw httpError(404, "Leave request not found");
  return { leave, own };
}

router.put("/:id", asyncHandler(async (req, res) => {
  const { leave, own } = await loadForChange(req, { allowOwn: true });
  const fields = leaveFields(req.body);
  if (own && !may(req.user, "manage")) {
    await assertLeaveAllowed(req.user, fields, leave._id);
  } else {
    const others = await Leave.find({ _id: { $ne: leave._id }, userId: leave.userId, status: { $in: ["pending", "approved"] } }).select("startDate endDate status");
    const clash = others.find((l) => overlaps(l, fields));
    if (clash) throw httpError(409, `This person already has a ${clash.status} leave from ${clash.startDate} to ${clash.endDate}`);
  }
  Object.assign(leave, fields, { days: leaveDays(fields) });
  await leave.save();
  await logActivity(req.user._id, req.user.organizationId, "leave_edited", `${leave._id}: ${fields.leaveType} ${fields.startDate} to ${fields.endDate}${own ? " (own request)" : ""}`, req.ip);
  res.json(await leave.populate("userId", "firstName lastName"));
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const { leave } = await loadForChange(req, { allowOwn: false });
  await Leave.deleteOne({ _id: leave._id });
  await logActivity(req.user._id, req.user.organizationId, "leave_deleted", `user ${leave.userId}: ${leave.leaveType} ${leave.startDate} to ${leave.endDate} (${leave.status})`, req.ip);
  res.json({ message: "Leave request deleted" });
}));

module.exports = router;
