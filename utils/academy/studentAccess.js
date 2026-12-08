// Who sees which students in the student directory, and who may change them.
// Admins see and manage every student. "All Students" opens every student of the academy; without it a
// teacher sees their own (utils/academy/progress.js) and everyone else none. "Assign Students" and
// "Edit Students" act only on students the person can see.
const User = require("../../models/User");
const { can } = require("../permissions");
const { httpError } = require("../identity");
const { teacherStudentIds } = require("./progress");

const isAdmin = (user) => ["superadmin", "org_admin"].includes(user.role);

// null means every student of the organization; otherwise the ids this person may see.
async function studentScope(user) {
  if (user.role === "student") return [];
  if (isAdmin(user) || can(user, "allStudents")) return null;
  if (user.role === "teacher") return teacherStudentIds(user);
  return [];
}

// The directory is for admins, teachers and anyone with "All Students"; never for students.
function assertDirectoryAccess(user) {
  if (user.role === "student" || !(isAdmin(user) || user.role === "teacher" || can(user, "allStudents"))) {
    throw httpError(403, "Ask your admin for the All Students permission");
  }
}

const canAssignStudents = (user) => isAdmin(user) || can(user, "assignStudents");
const canEditStudents = (user) => isAdmin(user) || can(user, "editStudents");

// The students among `ids` this person may act on; any other id is refused as not found.
async function assertVisibleStudents(user, ids) {
  const students = await User.find({ _id: { $in: ids }, organizationId: user.organizationId, role: "student" }).select("_id assignedTeacher courseIds").lean();
  if (students.length !== new Set(ids.map(String)).size) throw httpError(404, "Student not found");
  const scope = await studentScope(user);
  if (scope) {
    const visible = new Set(scope.map(String));
    if (students.some((s) => !visible.has(String(s._id)))) throw httpError(404, "Student not found");
  }
  return students;
}

module.exports = { studentScope, assertDirectoryAccess, canAssignStudents, canEditStudents, assertVisibleStudents };
