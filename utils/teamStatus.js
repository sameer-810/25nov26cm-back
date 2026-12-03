// Who is present, absent, on approved leave or on a holiday on one date (GET /api/leaves/team-status).
//
// Who a viewer sees (a student: only themselves):
//   - an admin: every staff member;
//   - everyone else, when the organization switched Approved Leave Visibility on: every staff member;
//   - otherwise a manager sees their team and themselves, anyone else only themselves.
// Present/absent comes from attendance, which stays private: admins see it for everyone, managers for
// their team, everyone for themselves; for the rest it reads "hidden". Only approved leave counts;
// pending, rejected and cancelled requests never show as absence. Holidays are the organization's
// active business calendars' holidays.
const User = require("../models/User");
const Leave = require("../models/Leave");
const Attendance = require("../models/Attendance");
const Organization = require("../models/Organization");
const BusinessCalendar = require("../models/BusinessCalendar");
const { teamMemberIds } = require("./team");
const { isValidDateString } = require("./dates");
const { getOrgToday } = require("./orgTime");
const { isObjectId, httpError } = require("./identity");

const STAFF = { role: { $nin: ["student", "superadmin"] } };
const PRESENT = { present: "present", late: "present", half_day: "present", pending: "pending", absent: "absent" };

async function teamStatus(viewer, query) {
  const { organizationId } = viewer;
  const today = await getOrgToday(organizationId);
  const date = query.date ?? today;
  if (!isValidDateString(date)) throw httpError(400, "Choose a valid date");

  const org = await Organization.findById(organizationId).select("approvedLeaveVisible").lean();
  const isAdmin = viewer.role === "org_admin";
  const everyone = isAdmin || !!org?.approvedLeaveVisible;
  const team = viewer.role === "manager" ? new Set((await teamMemberIds(viewer)).map(String)) : new Set();
  team.add(String(viewer._id));

  // A student sees only themselves; staff see staff, never students.
  const filter = { organizationId, isActive: true, ...(viewer.role === "student" ? { _id: viewer._id } : STAFF) };
  if (!everyone) filter._id = { $in: [...team] };
  if (query.departmentId) {
    if (!isObjectId(String(query.departmentId))) throw httpError(400, "Invalid department");
    filter.departmentId = String(query.departmentId);
  }
  if (query.userId) {
    if (!isObjectId(String(query.userId))) throw httpError(400, "Invalid person");
    filter._id = everyone || team.has(String(query.userId)) ? String(query.userId) : { $in: [] };
  }

  const people = await User.find(filter).select("firstName lastName photoUrl role departmentId position")
    .populate("departmentId", "departmentName").sort({ firstName: 1, lastName: 1 }).limit(2000).lean();
  const ids = people.map((p) => p._id);
  const [leaves, records, calendars] = await Promise.all([
    Leave.find({ organizationId, userId: { $in: ids }, status: "approved", startDate: { $lte: date }, endDate: { $gte: date } })
      .select("userId leaveType startDate endDate isHalfDay halfDayPeriod").lean(),
    Attendance.find({ organizationId, userId: { $in: ids }, date }).select("userId status").lean(),
    BusinessCalendar.find({ organizationId, isActive: true, "holidays.date": date }).select("holidays").lean(),
  ]);
  const holiday = calendars.flatMap((c) => c.holidays).find((h) => h.date === date);
  const leaveOf = new Map(leaves.map((l) => [String(l.userId), l]));
  const recordOf = new Map(records.map((r) => [String(r.userId), r]));

  const rows = people.map((p) => {
    const id = String(p._id);
    const leave = leaveOf.get(id) || null;
    const seesAttendance = isAdmin || team.has(id);
    const record = recordOf.get(id);
    let status;
    if (leave && !leave.isHalfDay) status = "on_leave";
    else if (holiday) status = "holiday";
    else if (!seesAttendance) status = leave ? "on_leave" : "hidden";
    else if (record) status = PRESENT[record.status] || "present";
    else if (leave) status = "on_leave";
    else status = date < today ? "absent" : "not_marked";
    return {
      _id: p._id, firstName: p.firstName, lastName: p.lastName, photoUrl: p.photoUrl || "", role: p.role, position: p.position || "",
      departmentName: p.departmentId?.departmentName || "", status,
      leave: leave && { leaveType: leave.leaveType, startDate: leave.startDate, endDate: leave.endDate, isHalfDay: leave.isHalfDay, halfDayPeriod: leave.halfDayPeriod, status: "approved" },
    };
  });
  const counts = rows.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
  return { date, everyone, holiday: holiday ? { date, name: holiday.name || "Holiday" } : null, counts, people: rows };
}

module.exports = { teamStatus };
