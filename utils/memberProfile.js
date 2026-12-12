const mongoose = require("mongoose");
const User = require("../models/User");
const Organization = require("../models/Organization");
const TimeEntry = require("../models/TimeEntry");
const UserSession = require("../models/UserSession");
const Attendance = require("../models/Attendance");
const Enquiry = require("../models/Enquiry");
const Ticket = require("../models/Ticket");
const TicketEvent = require("../models/TicketEvent");
const { httpError, isObjectId } = require("./identity");
const { teamMemberFilter } = require("./team");
const { can } = require("./permissions");
const { hasToolAccess } = require("./toolAccess");
const { stageOf, OPEN_STATUSES } = require("./leadStages");
const { visibleStudentIds, studentProgress } = require("./academy/progress");
const { mcqProgress } = require("./mcq/progress");
const { getOrgToday } = require("./orgTime");

const Leave = require("../models/Leave");
const { PROFILE_FIELDS: DETAIL_FIELDS } = require("./profileFields");
const Batch = require("../models/Batch");
const Course = require("../models/Course");
const { assignmentHistory } = require("./academy/batchMembership");
const StudentImport = require("../models/StudentImport");
const { missingDetails, isPlaceholderEmail } = require("./studentImport");

const STUDENT_DETAILS = ["Full name", "Contact", "Email", "Course", "Joining date", "Current education"];

// A student's academic details, which details are still missing, and, for admins, what the student
// import read for them (original cells, columns it had no field for, warnings). Passwords never.
async function studentSection(member, admin) {
  const organizationId = member.organizationId?._id || member.organizationId;
  const [batches, enrolled, history, imported] = await Promise.all([
    Batch.find({ organizationId, students: member._id })
      .select("batchName status courseId teacherId startDate endDate isActive").populate("courseId", "title").populate("teacherId", "firstName lastName")
      .sort({ startDate: -1 }).limit(50).lean(),
    Course.find({ organizationId, _id: { $in: member.courseIds || [] } }).select("title").lean(),
    assignmentHistory(organizationId, member._id),
    admin ? StudentImport.findOne({ studentId: member._id }).select("fileName row original extra warnings timesImported createdAt updatedAt").lean() : null,
  ]);
  const missing = missingDetails(member);
  const rows = batches.map((b) => ({
    _id: b._id, batchName: b.batchName, courseId: b.courseId?._id || null, course: b.courseId?.title || "",
    status: b.isActive === false ? "archived" : b.status || "",
    teacher: b.teacherId ? `${b.teacherId.firstName} ${b.teacherId.lastName}`.trim() : "",
    startDate: b.startDate || "", endDate: b.endDate || "",
  }));
  // Enrolled courses plus the courses of their batches. A course's status is its most current batch's.
  const courses = new Map(enrolled.map((c) => [String(c._id), { _id: c._id, title: c.title, enrolled: true }]));
  for (const row of rows) {
    if (row.courseId && !courses.has(String(row.courseId))) courses.set(String(row.courseId), { _id: row.courseId, title: row.course, enrolled: false });
  }
  for (const course of courses.values()) {
    const statuses = rows.filter((r) => String(r.courseId) === String(course._id)).map((r) => r.status);
    course.status = ["active", "upcoming", "completed", "cancelled", "archived"].find((s) => statuses.includes(s)) || "no batch yet";
  }
  return {
    batches: rows,
    courses: [...courses.values()],
    history,
    missing,
    completion: Math.round(((STUDENT_DETAILS.length - missing.length) / STUDENT_DETAILS.length) * 100),
    import: imported || null,
  };
}

const PROFILE_FIELDS = "firstName lastName username email phone role extraRoles userId photoUrl isActive certificate certificateGivenAt courseIds createdAt organizationId managerId assignedTeacher "
  + `departmentId position education location studentWhatsapp parentWhatsapp biometricId ${Object.keys(DETAIL_FIELDS).join(" ")}`;

// Who may open whose profile: admins anyone in their organization, managers their team,
// teachers their students, staff with All Students any student, and everyone themselves (utils/team.js, utils/academy/progress.js).
async function loadMember(viewer, memberId) {
  if (!isObjectId(String(memberId))) throw httpError(404, "Member not found");
  const member = await User.findOne({ _id: String(memberId), organizationId: viewer.organizationId }).select(PROFILE_FIELDS).populate("organizationId", "name type")
    .populate("departmentId", "departmentName").populate("managerId", "firstName lastName").lean();
  if (!member) throw httpError(404, "Member not found");
  if (String(member._id) === String(viewer._id) || viewer.role === "org_admin") return member;
  if (viewer.role === "manager" && await User.exists({ _id: member._id, ...(await teamMemberFilter(viewer, { includeInactive: true })) })) return member;
  // "All Students" opens every student's profile to staff (utils/academy/studentAccess.js).
  if (member.role === "student" && viewer.role !== "student" && can(viewer, "allStudents")) return member;
  if (viewer.role === "teacher" && member.role === "student") {
    const visible = await visibleStudentIds(viewer);
    if (!visible || visible.some((id) => String(id) === String(member._id))) return member;
  }
  throw httpError(404, "Member not found");
}

const sum = (rows) => rows.reduce((total, r) => total + (r.duration || 0), 0);
const dateFilter = (from, to) => (from || to ? { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } : undefined);
// Dates stored as instants, for a YYYY-MM-DD range (whole days, UTC).
const instantFilter = (from, to) => (from || to ? { ...(from ? { $gte: new Date(`${from}T00:00:00Z`) } : {}), ...(to ? { $lt: new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000) } : {}) } : undefined);

async function timeSection(member, from, to) {
  const date = dateFilter(from, to);
  const entries = await TimeEntry.find({ userId: member._id, status: { $ne: "running" }, ...(date ? { date } : {}) })
    .select("date taskName category startTime endTime duration source status rejectionReason").sort({ date: -1, startTime: 1 }).limit(2000).lean();
  const approved = entries.filter((e) => !["pending", "rejected"].includes(e.status));
  const manual = entries.filter((e) => e.source === "manual");
  const daily = {};
  for (const e of approved) daily[e.date] = (daily[e.date] || 0) + e.duration;
  return {
    approvedMinutes: sum(approved),
    manual: {
      total: manual.length,
      approved: manual.filter((e) => !["pending", "rejected"].includes(e.status)).length,
      pending: manual.filter((e) => e.status === "pending").length,
      rejected: manual.filter((e) => e.status === "rejected").length,
      pendingMinutes: sum(manual.filter((e) => e.status === "pending")),
    },
    daily: Object.entries(daily).map(([day, minutes]) => ({ date: day, minutes })).sort((a, b) => b.date.localeCompare(a.date)),
    entries: entries.slice(0, 200),
  };
}

async function sessionSection(member, from, to) {
  const loginAt = instantFilter(from, to);
  const sessions = await UserSession.find({ userId: member._id, ...(loginAt ? { loginAt } : {}) }).sort({ loginAt: -1 }).limit(500).lean();
  const rows = sessions.map((s) => {
    const end = s.logoutAt || s.lastSeenAt;
    return { loginAt: s.loginAt, logoutAt: s.logoutAt, lastSeenAt: s.lastSeenAt, minutes: Math.max(0, Math.round((end - s.loginAt) / 60000)), signedOut: !!s.logoutAt };
  });
  return { count: rows.length, totalMinutes: rows.reduce((t, r) => t + r.minutes, 0), sessions: rows.slice(0, 100) };
}

async function attendanceSection(member, from, to) {
  const date = dateFilter(from, to);
  const rows = await Attendance.find({ userId: member._id, organizationId: member.organizationId._id, ...(date ? { date } : {}) })
    .select("date status checkInTime checkOutTime").sort({ date: -1 }).limit(400).lean();
  const counts = rows.reduce((all, r) => ({ ...all, [r.status]: (all[r.status] || 0) + 1 }), {});
  return { total: rows.length, ...counts, records: rows.slice(0, 100) };
}

async function leadSection(member, from, to) {
  const organizationId = member.organizationId._id;
  const today = await getOrgToday(organizationId);
  const created = instantFilter(from, to);
  const leads = await Enquiry.find({ organizationId, isActive: true, assignedTo: member._id, ...(created ? { createdAt: created } : {}) })
    .select("name status source nextFollowUpDate createdAt").lean();
  // Activity this person wrote on any lead, and leads moved to or from them, in the period.
  const at = created ? { "notes.createdAt": created } : {};
  const activity = await Enquiry.aggregate([
    { $match: { organizationId: new mongoose.Types.ObjectId(String(organizationId)), "notes.authorId": member._id } },
    { $unwind: "$notes" },
    { $match: { "notes.authorId": member._id, ...at } },
    { $group: { _id: "$notes.kind", n: { $sum: 1 } } },
  ]);
  const transfers = await Enquiry.aggregate([
    { $match: { organizationId: new mongoose.Types.ObjectId(String(organizationId)), $or: [{ "notes.fromUserId": member._id }, { "notes.toUserId": member._id }] } },
    { $unwind: "$notes" },
    { $match: { "notes.kind": "assigned", ...at, $or: [{ "notes.fromUserId": member._id }, { "notes.toUserId": member._id }] } },
    { $project: { name: 1, at: "$notes.createdAt", from: "$notes.fromUserId", to: "$notes.toUserId", reason: "$notes.reason" } },
    { $sort: { at: -1 } }, { $limit: 100 },
  ]);
  const of = (kind) => activity.find((a) => a._id === kind)?.n || 0;
  const open = leads.filter((l) => OPEN_STATUSES.includes(l.status));
  return {
    assigned: leads.length,
    new: leads.filter((l) => l.status === "new").length,
    hot: leads.filter((l) => stageOf(l.status) === "hot").length,
    converted: leads.filter((l) => ["completed", "converted"].includes(l.status)).length,
    pendingFollowUps: open.filter((l) => l.nextFollowUpDate && l.nextFollowUpDate <= today).length,
    completedFollowUps: of("followup"),
    calls: of("call"), notes: of("note"), discussions: of("discussion"), whatsapp: of("whatsapp"),
    transferredOut: transfers.filter((t) => String(t.from) === String(member._id)).length,
    transferredIn: transfers.filter((t) => String(t.to) === String(member._id)).length,
    currentlyOwned: await Enquiry.countDocuments({ organizationId, isActive: true, assignedTo: member._id }),
    transfers: transfers.slice(0, 50),
    leads: leads.slice(0, 100),
  };
}

async function ticketSection(member, from, to) {
  const organizationId = member.organizationId._id;
  const created = instantFilter(from, to);
  const [raised, assigned, resolved, events] = await Promise.all([
    Ticket.countDocuments({ organizationId, requesterId: member._id, ...(created ? { createdAt: created } : {}) }),
    Ticket.find({ organizationId, agentId: member._id, isArchived: false }).select("ticketKey subject status statusType priority updatedAt").sort({ updatedAt: -1 }).limit(100).lean(),
    Ticket.countDocuments({ organizationId, agentId: member._id, statusType: { $in: ["resolved", "closed"] }, ...(created ? { resolvedAt: created } : {}) }),
    TicketEvent.find({ organizationId, actorId: member._id, ...(created ? { createdAt: created } : {}) }).select("type attachments meta createdAt ticketId").lean(),
  ]);
  const of = (type) => events.filter((e) => e.type === type);
  return {
    raised,
    currentlyAssigned: assigned.length,
    pending: assigned.filter((t) => ["open", "pending"].includes(t.statusType)).length,
    resolved,
    replies: of("comment").length,
    internalNotes: of("note").length,
    attachments: events.reduce((n, e) => n + (e.attachments?.length || 0), 0),
    transfersMade: of("assignment").filter((e) => e.meta?.from?.agentId && String(e.meta.from.agentId) !== String(e.meta?.to?.agentId)).length,
    tickets: assigned.slice(0, 50),
  };
}

// The profile with every section the viewer may see. Sections are left out, not emptied,
// when the viewer may not see them or the organization doesn't use the feature.
async function memberProfile(viewer, memberId, { from = "", to = "" } = {}) {
  const member = await loadMember(viewer, memberId);
  const org = await Organization.findById(viewer.organizationId).select("type features").lean();
  const on = (feature) => org?.features?.[feature] !== false;
  const self = String(member._id) === String(viewer._id);
  const admin = viewer.role === "org_admin";
  const sections = {};
  if (member.role === "student") {
    sections.student = await studentSection(member, admin);
    // The import's stand-in address for students without one isn't a real email: show none.
    if (isPlaceholderEmail(member.email)) member.email = "";
  }
  const staffMember = ["manager", "teacher", "employee", "member", "org_admin"].includes(member.role);

  if (on("timeTracking") && (admin || self || can(viewer, "teamTimeTracking") || viewer.role === "manager")) {
    sections.timeTracking = await timeSection(member, from, to);
    sections.sessions = await sessionSection(member, from, to);
  }
  if (on("attendance")) sections.attendance = await attendanceSection(member, from, to);
  if (on("leaves") && (admin || self || viewer.role === "manager" || viewer.role === "teacher")) sections.leave = await leaveSection(member, from, to);
  if (on("crm") && staffMember && (admin || viewer.role === "manager" || (self && hasToolAccess(viewer, "crm")))) sections.leads = await leadSection(member, from, to);
  if (on("tickets") && (admin || viewer.role === "manager" || (self && hasToolAccess(viewer, "tickets")))) sections.tickets = await ticketSection(member, from, to);
  if (member.role === "student" && org?.type === "academy") {
    if (on("lectures") && (admin || can(viewer, "studentProgress"))) {
      const progress = await studentProgress(viewer.organizationId, member._id, { from, to });
      sections.progress = { courses: progress.courses, pending: progress.topics.filter((t) => t.status === "pending") };
    }
    if (on("mcq") && (admin || can(viewer, "mcq"))) sections.mcq = await mcqProgress(viewer.organizationId, member._id, { from, to });
  }
  return { member, period: { from, to }, sections };
}

// Leave requests overlapping the period (the latest 50 without one), with their status.
async function leaveSection(member, from, to) {
  const filter = { userId: member._id, ...(to ? { startDate: { $lte: to } } : {}), ...(from ? { endDate: { $gte: from } } : {}) };
  const leaves = await Leave.find(filter).select("leaveType startDate endDate isHalfDay days status").sort({ startDate: -1 }).limit(50).lean();
  const approvedDays = leaves.filter((l) => l.status === "approved").reduce((t, l) => t + (l.days || 0), 0);
  return { approvedDays, pending: leaves.filter((l) => l.status === "pending").length, leaves };
}

module.exports = { memberProfile, leaveSection, loadMember, timeSection, sessionSection, attendanceSection, leadSection, ticketSection };
