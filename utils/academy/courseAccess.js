const Batch = require("../../models/Batch");
const Course = require("../../models/Course");
const { httpError } = require("../identity");
const { can } = require("../permissions");

// Who may change a course (its details, image and syllabus): an admin, the person who created it,
// or a teacher of one of its active batches. Anyone else in the organization can only read it.
async function canEditCourse(user, course) {
  if (user.role === "org_admin") return true;
  if (String(course.createdBy) === String(user._id)) return true;
  return !!(await Batch.exists({ organizationId: user.organizationId, courseId: course._id, teacherId: user._id, isActive: true }));
}

async function assertCanEditCourse(user, course) {
  if (!(await canEditCourse(user, course))) throw httpError(403, "Only the course's creator, its batch teachers or an admin can change this course");
}

// Managing any batch (create, edit, archive, its teacher and students) is the admin's, and anyone's
// given "Manage Batches". A teacher without it still creates and edits the batches they teach.
const canManageBatches = (user) => user.role === "org_admin" || (user.role !== "student" && can(user, "manageBatches"));

// The batches a person sees, as a filter: admins and managers see all of them, teachers the ones they
// teach, students the ones they are in. "All Batches" widens a teacher's view, and an Employee or
// Member account given "Batches" sees every batch, read only.
function batchScope(user) {
  if (["org_admin", "manager"].includes(user.role) || can(user, "allBatches") || canManageBatches(user)) return {};
  if (user.role === "teacher") return { teacherId: user._id };
  if (user.role !== "student" && can(user, "batches")) return {};
  return { students: user._id };
}

// The Batches and Syllabus pages come with Lectures, or with their own switch for other roles.
function assertPageAccess(user, key) {
  if (!can(user, "lectures") && !can(user, key) && !canManageBatches(user)) throw httpError(403, "Ask your admin for access to this page");
}

// The courses whose syllabus a person sees: null means every course. Otherwise the courses of
// the batches they see, plus, for a teacher, the courses they created.
async function syllabusCourseIds(user) {
  if (can(user, "syllabus")) return null;
  const scope = batchScope(user);
  if (!Object.keys(scope).length) return null;
  const ids = await Batch.distinct("courseId", { organizationId: user.organizationId, isActive: true, ...scope });
  if (user.role === "teacher") ids.push(...await Course.distinct("_id", { organizationId: user.organizationId, createdBy: user._id }));
  return ids;
}

module.exports = { canManageBatches, canEditCourse, assertCanEditCourse, batchScope, assertPageAccess, syllabusCourseIds };
