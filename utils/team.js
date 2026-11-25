const User = require("../models/User");

const STAFF_VISIBLE_ROLES = ["teacher", "student", "manager", "employee"];

// The members a user is responsible for. Teachers see their assigned students,
// managers see their own employees plus employees nobody manages yet, and org
// admins see every non-admin member of the organization.
function teamMemberFilter(user, { includeInactive = false } = {}) {
  const filter = { organizationId: user.organizationId };
  if (!includeInactive) filter.isActive = true;
  if (user.role === "teacher") return { ...filter, role: "student", assignedTeacher: user._id };
  if (user.role === "manager") return { ...filter, role: "employee", managerId: { $in: [user._id, null] } };
  return { ...filter, role: { $in: STAFF_VISIBLE_ROLES } };
}

// True when the user's role is scoped to a subset of the organization.
const isScopedStaff = (user) => user.role === "teacher" || user.role === "manager";

async function teamMemberIds(user, options) {
  return User.find(teamMemberFilter(user, options)).distinct("_id");
}

module.exports = { teamMemberFilter, teamMemberIds, isScopedStaff, STAFF_VISIBLE_ROLES };
