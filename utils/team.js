const User = require("../models/User");
const { teacherStudentIds } = require("./academy/progress");

const STAFF_VISIBLE_ROLES = ["teacher", "student", "manager", "employee"];

// The members a user is responsible for. Teachers see their students (the batches they teach and the
// students assigned to them, as on the Students page), managers see their own employees plus employees
// nobody manages yet, and org admins see every non-admin member of the organization. Async because a
// teacher's batch students live on the batches: always await it.
async function teamMemberFilter(user, { includeInactive = false } = {}) {
  const filter = { organizationId: user.organizationId };
  if (!includeInactive) filter.isActive = true;
  if (user.role === "teacher") return { ...filter, role: "student", _id: { $in: await teacherStudentIds(user) } };
  if (user.role === "manager") return { ...filter, role: "employee", managerId: { $in: [user._id, null] } };
  return { ...filter, role: { $in: STAFF_VISIBLE_ROLES } };
}

// True when the user's role is scoped to a subset of the organization.
const isScopedStaff = (user) => user.role === "teacher" || user.role === "manager";

async function teamMemberIds(user, options) {
  return User.find(await teamMemberFilter(user, options)).distinct("_id");
}

module.exports = { teamMemberFilter, teamMemberIds, isScopedStaff, STAFF_VISIBLE_ROLES };
