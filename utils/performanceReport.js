const User = require("../models/User");
const Lecture = require("../models/Lecture");
const LectureAttendance = require("../models/LectureAttendance");
const TimeEntry = require("../models/TimeEntry");
const Organization = require("../models/Organization");
const { teamMemberFilter } = require("./team");
const { timeSection, sessionSection, attendanceSection, leadSection, ticketSection } = require("./memberProfile");

const STAFF_ROLES = ["manager", "teacher", "employee", "member"];
const MAX_MEMBERS = 300;

// Whose numbers the viewer may see: an admin everyone on the staff, a manager their team,
// anyone else given the Performance Reports permission the whole staff.
async function scopeFilter(viewer) {
  if (viewer.role === "manager") return teamMemberFilter(viewer, { includeInactive: true });
  return { organizationId: viewer.organizationId, role: { $in: STAFF_ROLES } };
}

// One row per staff member for the period. Reuses the member profile's sections, so the
// report and each profile always agree.
// ponytail: about eight queries per person, capped at 300 people; aggregate per section if
// organizations outgrow that.
async function performanceRows(viewer, { from = "", to = "", role = "" } = {}) {
  const filter = { ...(await scopeFilter(viewer)), _id: { $ne: viewer._id } };
  // Narrowing by role never widens the scope: a role outside it matches nobody.
  if (role && STAFF_ROLES.includes(role)) {
    const allowed = filter.role?.$in || [filter.role];
    filter.role = allowed.includes(role) ? role : { $in: [] };
  }
  const members = await User.find(filter).select("firstName lastName username role isActive organizationId").sort({ role: 1, firstName: 1 }).limit(MAX_MEMBERS).lean();
  const org = await Organization.findById(viewer.organizationId).select("features").lean();
  const on = (feature) => org?.features?.[feature] !== false;
  const range = from || to ? { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } : null;

  const rows = [];
  for (const m of members) {
    const member = { ...m, organizationId: { _id: m.organizationId } };
    const [time, sessions, attendance, leads, tickets] = await Promise.all([
      on("timeTracking") ? timeSection(member, from, to) : null,
      sessionSection(member, from, to),
      on("attendance") ? attendanceSection(member, from, to) : null,
      on("crm") ? leadSection(member, from, to) : null,
      on("tickets") ? ticketSection(member, from, to) : null,
    ]);
    const teaching = m.role === "teacher" ? {
      lecturesTaught: await Lecture.countDocuments({ organizationId: m.organizationId, teacherId: m._id, status: "completed", isActive: true, ...(range ? { date: range } : {}) }),
      studentsMarked: await LectureAttendance.countDocuments({ organizationId: m.organizationId, markedBy: m._id, ...(range ? { date: range } : {}) }),
    } : {};
    rows.push({
      _id: m._id, name: `${m.firstName} ${m.lastName}`.trim(), username: m.username, role: m.role, isActive: m.isActive,
      approvedMinutes: time?.approvedMinutes ?? null,
      manualPending: time?.manual.pending ?? null, manualRejected: time?.manual.rejected ?? null,
      sessions: sessions.count, sessionMinutes: sessions.totalMinutes,
      present: attendance ? (attendance.present || 0) : null, late: attendance ? (attendance.late || 0) : null, absent: attendance ? (attendance.absent || 0) : null,
      leadsAssigned: leads?.assigned ?? null, leadsConverted: leads?.converted ?? null, calls: leads?.calls ?? null, followUpsDone: leads?.completedFollowUps ?? null,
      ticketsRaised: tickets?.raised ?? null, ticketsResolved: tickets?.resolved ?? null, ticketReplies: tickets?.replies ?? null,
      ...teaching,
    });
  }
  return rows;
}

// Manual time entries and what happened to them, for the same people and dates.
async function approvalHistory(memberIds, { from = "", to = "" } = {}) {
  const date = from || to ? { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } : null;
  return TimeEntry.find({ userId: { $in: memberIds }, source: "manual", ...(date ? { date } : {}) })
    .populate("userId", "firstName lastName").populate("reviewedBy", "firstName lastName")
    .select("userId date taskName startTime endTime duration status reviewedBy reviewedAt rejectionReason")
    .sort({ date: -1 }).limit(5000).lean();
}

module.exports = { performanceRows, approvalHistory, STAFF_ROLES };
