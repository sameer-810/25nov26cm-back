// The student directory: search, filter, open a profile, and assign students to batches and teachers.
// Who sees which students and who may assign them: utils/academy/studentAccess.js.
const express = require("express");
const Batch = require("../models/Batch");
const User = require("../models/User");
const StudentAssignment = require("../models/StudentAssignment");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { assertOrgUsers } = require("../utils/refs");
const { escapeRegex } = require("../utils/mcq/scope");
const { batchScope } = require("../utils/academy/courseAccess");
const { logActivity } = require("../utils/activityLogger");
const { studentScope, assertDirectoryAccess, canAssignStudents, canEditStudents, assertVisibleStudents } = require("../utils/academy/studentAccess");

const router = express.Router();
const PAGE_SIZE = 50;
const MAX_BULK = 500;
const name = (u) => (u ? `${u.firstName} ${u.lastName === "-" ? "" : u.lastName}`.trim() : "");

router.use(authMiddleware);

const idParam = (value, label) => {
  if (!value) return null;
  if (!isObjectId(String(value))) throw httpError(400, `Invalid ${label}`);
  return String(value);
};

// Choices for the directory's filters and the assign form: the batches this person can see, their
// courses, and the academy's active teachers.
router.get("/options", asyncHandler(async (req, res) => {
  const { user } = req;
  assertDirectoryAccess(user);
  const { organizationId } = user;
  const [batches, teachers] = await Promise.all([
    Batch.find({ organizationId, isActive: true, ...batchScope(user) }).select("batchName courseId teacherId").populate("courseId", "title").sort({ batchName: 1 }).lean(),
    User.find({ organizationId, role: "teacher", isActive: true }).select("firstName lastName").sort({ firstName: 1 }).lean(),
  ]);
  const courses = new Map(batches.filter((b) => b.courseId).map((b) => [String(b.courseId._id), { _id: b.courseId._id, title: b.courseId.title }]));
  res.json({
    batches: batches.map((b) => ({ _id: b._id, batchName: b.batchName, course: b.courseId?.title || "" })),
    courses: [...courses.values()].sort((x, y) => x.title.localeCompare(y.title)),
    teachers: teachers.map((t) => ({ _id: t._id, name: name(t) })),
  });
}));

router.get("/", asyncHandler(async (req, res) => {
  const { user } = req;
  assertDirectoryAccess(user);
  const { organizationId } = user;
  const and = [{ organizationId, role: "student" }];
  const scope = await studentScope(user);
  if (scope) and.push({ _id: { $in: scope } });

  const status = String(req.query.status || "all");
  if (status === "active") and.push({ isActive: true });
  else if (status === "inactive") and.push({ isActive: false });
  const q = String(req.query.q || "").trim().slice(0, 100);
  if (q) {
    const re = new RegExp(escapeRegex(q), "i");
    and.push({ $or: [{ firstName: re }, { lastName: re }, { username: re }, { userId: re }] });
  }
  const batchId = idParam(req.query.batchId, "batch");
  if (batchId) and.push({ _id: { $in: await Batch.find({ _id: batchId, organizationId }).distinct("students") } });
  const courseId = idParam(req.query.courseId, "course");
  if (courseId) and.push({ _id: { $in: await Batch.find({ organizationId, courseId, isActive: true }).distinct("students") } });
  const teacherId = idParam(req.query.teacherId, "teacher");
  if (teacherId) {
    const taught = await Batch.find({ organizationId, teacherId, isActive: true }).distinct("students");
    and.push({ $or: [{ assignedTeacher: teacherId }, { _id: { $in: taught } }] });
  }

  const filter = { $and: and };
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const [total, students] = await Promise.all([
    User.countDocuments(filter),
    User.find(filter).select("firstName lastName username userId isActive course assignedTeacher certificate")
      .populate("assignedTeacher", "firstName lastName").sort({ firstName: 1, lastName: 1 })
      .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
  ]);
  const batches = await Batch.find({ organizationId, isActive: true, students: { $in: students.map((s) => s._id) } })
    .select("batchName students").lean();
  res.json({
    students: students.map((s) => ({
      ...s,
      teacher: s.assignedTeacher ? { _id: s.assignedTeacher._id, name: name(s.assignedTeacher) } : null,
      assignedTeacher: undefined,
      batches: batches.filter((b) => b.students.some((id) => String(id) === String(s._id))).map((b) => ({ _id: b._id, batchName: b.batchName })),
    })),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    canAssign: canAssignStudents(user),
    canEdit: canEditStudents(user),
  });
}));

// Batch and teacher changes for one or many students. A student already in the batch, or already with
// that teacher, is left as is, so nothing is assigned twice. Every change goes into the history.
router.post("/assign", asyncHandler(async (req, res) => {
  const { user } = req;
  if (!canAssignStudents(user)) throw httpError(403, "Ask your admin for the Assign Students permission");
  const { organizationId } = user;
  const ids = [...new Set((Array.isArray(req.body.studentIds) ? req.body.studentIds : []).map(String))];
  if (!ids.length) throw httpError(400, "Choose at least one student");
  if (ids.length > MAX_BULK) throw httpError(400, `Up to ${MAX_BULK} students at a time`);
  if (!ids.every(isObjectId)) throw httpError(400, "Invalid student");
  const { batchId, batchAction = "add", teacherId } = req.body;
  if (!batchId && teacherId === undefined) throw httpError(400, "Choose a batch or a teacher");
  if (!["add", "remove"].includes(batchAction)) throw httpError(400, "batchAction must be add or remove");

  const students = await assertVisibleStudents(user, ids);
  const events = [];
  const result = { added: 0, removed: 0, unchanged: 0, teacherChanged: 0 };

  if (batchId) {
    if (!isObjectId(String(batchId))) throw httpError(400, "Invalid batch");
    // Only a batch this person can see; a teacher without "All Batches" works with their own batches.
    const batch = await Batch.findOne({ _id: String(batchId), organizationId, isActive: true, ...batchScope(user) }).select("students batchName");
    if (!batch) throw httpError(404, "Batch not found");
    const inBatch = new Set(batch.students.map(String));
    const changing = ids.filter((id) => (batchAction === "add" ? !inBatch.has(id) : inBatch.has(id)));
    if (changing.length) {
      await Batch.updateOne({ _id: batch._id }, batchAction === "add" ? { $addToSet: { students: { $each: changing } } } : { $pull: { students: { $in: changing } } });
    }
    result[batchAction === "add" ? "added" : "removed"] = changing.length;
    result.unchanged = ids.length - changing.length;
    events.push(...changing.map((studentId) => ({ organizationId, studentId, kind: batchAction === "add" ? "batch_added" : "batch_removed", batchId: batch._id, byUserId: user._id })));
  }

  if (teacherId !== undefined) {
    const [teacher] = teacherId ? await assertOrgUsers([teacherId], organizationId, "teacher", { roles: ["teacher"] }) : [null];
    const changing = students.filter((s) => String(s.assignedTeacher || "") !== String(teacher || ""));
    if (changing.length) await User.updateMany({ _id: { $in: changing.map((s) => s._id) } }, { $set: { assignedTeacher: teacher || null } });
    result.teacherChanged = changing.length;
    events.push(...changing.map((s) => ({
      organizationId, studentId: s._id, kind: teacher ? "teacher_set" : "teacher_cleared",
      teacherId: teacher || undefined, previousTeacherId: s.assignedTeacher || undefined, byUserId: user._id,
    })));
  }

  if (events.length) {
    await StudentAssignment.insertMany(events);
    await logActivity(user._id, organizationId, "students_assigned", `${events.length} student assignment change(s)`, req.ip);
  }
  res.json(result);
}));

router.get("/:id/assignments", asyncHandler(async (req, res) => {
  const { user } = req;
  assertDirectoryAccess(user);
  if (!isObjectId(req.params.id)) throw httpError(404, "Student not found");
  await assertVisibleStudents(user, [req.params.id]);
  const history = await StudentAssignment.find({ organizationId: user.organizationId, studentId: req.params.id })
    .sort({ createdAt: -1 }).limit(200)
    .populate("batchId", "batchName").populate("teacherId", "firstName lastName").populate("previousTeacherId", "firstName lastName").populate("byUserId", "firstName lastName")
    .lean();
  res.json(history.map((h) => ({
    _id: h._id, kind: h.kind, createdAt: h.createdAt,
    batch: h.batchId?.batchName || "", teacher: name(h.teacherId), previousTeacher: name(h.previousTeacherId), by: name(h.byUserId),
  })));
}));

module.exports = router;
