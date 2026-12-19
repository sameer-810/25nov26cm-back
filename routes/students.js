// The student directory: search, filter, open a profile, and assign students to batches and teachers.
// Who sees which students and who may assign them: utils/academy/studentAccess.js.
const express = require("express");
const Batch = require("../models/Batch");
const User = require("../models/User");
const StudentAssignment = require("../models/StudentAssignment");
const Course = require("../models/Course");
const { recordBatchChange, assignmentHistory } = require("../utils/academy/batchMembership");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { assertOrgUsers } = require("../utils/refs");
const { escapeRegex } = require("../utils/mcq/scope");
const { batchScope } = require("../utils/academy/courseAccess");
const { logActivity } = require("../utils/activityLogger");
const { exportWorkbook, importStudentSheet } = require("../utils/academy/studentSheet");
const { studentScope, assertDirectoryAccess, canAssignStudents, canEditStudents, assertVisibleStudents } = require("../utils/academy/studentAccess");

const router = express.Router();
// Rows per page the directory offers; 50 unless the page asks for another of these.
const PAGE_SIZES = [10, 50, 100, 500];
const PAGE_SIZE = 50;
const MAX_BULK = 500;
const name = (u) => (u ? `${u.firstName} ${u.lastName === "-" ? "" : u.lastName}`.trim() : "");

router.use(authMiddleware);

// Course names compared loosely: "Mscit & Ai" is "MSCIT & AI". Letters and digits only, "&" read as "and".
const courseKey = (text) => String(text || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");

// Every course of the organization, and the courses one student is listed under: on the course, in a
// batch of it, or with it typed on their record (an import) under the same name.
async function courseLookup(organizationId) {
  const courses = await Course.find({ organizationId }).select("title isActive").lean();
  const titles = new Map(courses.map((c) => [String(c._id), c.title]));
  const byKey = new Map(courses.filter((c) => c.isActive && courseKey(c.title)).map((c) => [courseKey(c.title), { _id: c._id, title: c.title }]));
  const coursesOf = (s, own) => {
    const ids = new Set([...(s.courseIds || []), ...own.map((b) => b.courseId)].filter(Boolean).map(String));
    const typed = byKey.get(courseKey(s.course));
    if (typed) ids.add(String(typed._id));
    return [...ids].filter((id) => titles.has(id)).map((id) => ({ _id: id, title: titles.get(id) }));
  };
  return { titles, coursesOf };
}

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
  const [batches, teachers, allCourses] = await Promise.all([
    Batch.find({ organizationId, isActive: true, ...batchScope(user) }).select("batchName courseId teacherId").populate("courseId", "title").sort({ batchName: 1 }).lean(),
    User.find({ organizationId, role: "teacher", isActive: true }).select("firstName lastName").sort({ firstName: 1 }).lean(),
    Course.find({ organizationId, isActive: true }).select("title").sort({ title: 1 }).limit(500).lean(),
  ]);
  res.json({
    batches: batches.map((b) => ({ _id: b._id, batchName: b.batchName, course: b.courseId?.title || "" })),
    // The course filter lists every course, including ones with no batch yet.
    courses: allCourses,
    teachers: teachers.map((t) => ({ _id: t._id, name: name(t) })),
    // Every course, for enrolling a student before a batch is arranged.
    allCourses,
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
  // Exact columns have their own filters: User ID and Username, each a partial, case-insensitive match.
  for (const field of ["userId", "username"]) {
    const value = String(req.query[field] || "").trim().slice(0, 100);
    if (value) and.push({ [field]: new RegExp(escapeRegex(value), "i") });
  }
  const batchId = idParam(req.query.batchId, "batch");
  if (batchId) and.push({ _id: { $in: await Batch.find({ _id: batchId, organizationId }).distinct("students") } });
  const { titles, coursesOf } = await courseLookup(organizationId);
  const courseId = idParam(req.query.courseId, "course");
  if (courseId) {
    // On the course, in a batch of it, or with it typed on their record (an import) under the same name.
    const title = titles.get(courseId);
    const typed = title ? (await User.distinct("course", { organizationId, role: "student" })).filter((t) => t && courseKey(t) === courseKey(title)) : [];
    and.push({ $or: [
      { courseIds: courseId },
      { _id: { $in: await Batch.find({ organizationId, courseId, isActive: true }).distinct("students") } },
      ...(typed.length ? [{ course: { $in: typed } }] : []),
    ] });
  }
  const teacherId = idParam(req.query.teacherId, "teacher");
  if (teacherId) {
    const taught = await Batch.find({ organizationId, teacherId, isActive: true }).distinct("students");
    and.push({ $or: [{ assignedTeacher: teacherId }, { _id: { $in: taught } }] });
  }

  const filter = { $and: and };
  // sort=name|userId|username, order=asc|desc. IDs like ak9 and ak10 sort by their number, and ties by name.
  const direction = req.query.order === "desc" ? -1 : 1;
  const sortField = { userId: "userId", username: "username" }[req.query.sort];
  const order = sortField ? { [sortField]: direction, firstName: 1, lastName: 1 } : { firstName: direction, lastName: direction };
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const size = PAGE_SIZES.includes(Number(req.query.limit)) ? Number(req.query.limit) : PAGE_SIZE;
  const [total, students] = await Promise.all([
    User.countDocuments(filter),
    User.find(filter).select("firstName lastName username userId isActive course courseIds assignedTeacher certificate")
      .populate("assignedTeacher", "firstName lastName").sort(order)
      .collation({ locale: "en", numericOrdering: true, strength: 2 })
      .skip((page - 1) * size).limit(size).lean(),
  ]);
  const batches = await Batch.find({ organizationId, isActive: true, students: { $in: students.map((s) => s._id) } })
    .select("batchName students courseId").lean();
  res.json({
    students: students.map((s) => {
      const own = batches.filter((b) => b.students.some((id) => String(id) === String(s._id)));
      return {
        ...s,
        courseIds: undefined,
        // The same courses the course filter finds the student under.
        courses: coursesOf(s, own),
        teacher: s.assignedTeacher ? { _id: s.assignedTeacher._id, name: name(s.assignedTeacher) } : null,
        assignedTeacher: undefined,
        batches: own.map((b) => ({ _id: b._id, batchName: b.batchName })),
      };
    }),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / size)),
    limit: size,
    canAssign: canAssignStudents(user),
    canEdit: canEditStudents(user),
  });
}));

// Every student this person can see, as an Excel file to edit and import back (utils/academy/studentSheet.js).
router.get("/export", asyncHandler(async (req, res) => {
  assertDirectoryAccess(req.user);
  const { coursesOf } = await courseLookup(req.user.organizationId);
  const book = await exportWorkbook(req.user, (s, own) => coursesOf(s, own).map((c) => c.title));
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="students-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  await book.xlsx.write(res);
  res.end();
}));

// The edited file back: updates existing students only, matched by Record ID. dryRun is the preview.
router.post("/import", asyncHandler(async (req, res) => {
  assertDirectoryAccess(req.user);
  res.json(await importStudentSheet({ user: req.user, rows: req.body.rows, dryRun: req.body.dryRun !== false, ip: req.ip }));
}));

// Course, batch and teacher changes for one or many students. A student already in the batch, on the
// course or with that teacher is left as is, so nothing is assigned twice. Every change goes into the
// history; removing an assignment never removes the student, their attendance or their progress.
// Body: { studentIds, batchId?, batchAction: add|remove|transfer, fromBatchId?, courseId?,
//         courseAction: add|remove|change, fromCourseId?, teacherId? (null clears) }
router.post("/assign", asyncHandler(async (req, res) => {
  const { user } = req;
  if (!canAssignStudents(user)) throw httpError(403, "Ask your admin for the Assign Students permission");
  const { organizationId } = user;
  const ids = [...new Set((Array.isArray(req.body.studentIds) ? req.body.studentIds : []).map(String))];
  if (!ids.length) throw httpError(400, "Choose at least one student");
  if (ids.length > MAX_BULK) throw httpError(400, `Up to ${MAX_BULK} students at a time`);
  if (!ids.every(isObjectId)) throw httpError(400, "Invalid student");
  const { batchId, batchAction = "add", fromBatchId, courseId, courseAction = "add", fromCourseId, teacherId } = req.body;
  if (!batchId && !courseId && teacherId === undefined) throw httpError(400, "Choose a course, a batch or a teacher");
  if (!["add", "remove", "transfer"].includes(batchAction)) throw httpError(400, "batchAction must be add, remove or transfer");
  if (!["add", "remove", "change"].includes(courseAction)) throw httpError(400, "courseAction must be add, remove or change");

  const students = await assertVisibleStudents(user, ids);
  // Only a batch this person can see; a teacher without "All Batches" works with their own batches.
  const loadBatch = async (id) => {
    if (!isObjectId(String(id))) throw httpError(400, "Choose a batch");
    const batch = await Batch.findOne({ _id: String(id), organizationId, isActive: true, ...batchScope(user) }).select("students batchName organizationId");
    if (!batch) throw httpError(404, "Batch not found");
    return batch;
  };
  const loadCourse = async (id) => {
    if (!isObjectId(String(id))) throw httpError(400, "Choose a course");
    const course = await Course.findOne({ _id: String(id), organizationId, isActive: true }).select("_id").lean();
    if (!course) throw httpError(404, "Course not found");
    return course._id;
  };
  const result = { added: 0, removed: 0, unchanged: 0, teacherChanged: 0 };
  let changes = 0;

  if (batchId) {
    const batch = await loadBatch(batchId);
    const source = batchAction === "transfer" ? await loadBatch(fromBatchId) : null;
    if (source && String(source._id) === String(batch._id)) throw httpError(400, "Choose a different batch to move to");
    const inBatch = new Set(batch.students.map(String));
    const inSource = new Set((source?.students || []).map(String));
    const joining = batchAction === "remove" ? [] : ids.filter((id) => !inBatch.has(id) && (!source || inSource.has(id)));
    const leaving = batchAction === "remove" ? ids.filter((id) => inBatch.has(id)) : ids.filter((id) => inSource.has(id));
    // The new batch first, so a failure part-way never leaves a student in neither.
    if (joining.length) await Batch.updateOne({ _id: batch._id }, { $addToSet: { students: { $each: joining } } });
    await recordBatchChange(batch, joining, [], user._id);
    const from = source || batch;
    if (leaving.length) await Batch.updateOne({ _id: from._id }, { $pull: { students: { $in: leaving } } });
    await recordBatchChange(from, [], leaving, user._id);
    result.added = joining.length;
    result.removed = leaving.length;
    result.unchanged = ids.length - new Set([...joining, ...leaving]).size;
    changes += joining.length + leaving.length;
  }

  if (courseId) {
    const course = await loadCourse(courseId);
    const previous = courseAction === "change" ? await loadCourse(fromCourseId) : null;
    const has = (s, c) => (s.courseIds || []).some((x) => String(x) === String(c));
    const joining = courseAction === "remove" ? [] : students.filter((s) => !has(s, course)).map((s) => s._id);
    const old = courseAction === "remove" ? course : previous;
    const leaving = old ? students.filter((s) => has(s, old)).map((s) => s._id) : [];
    if (joining.length) await User.updateMany({ _id: { $in: joining } }, { $addToSet: { courseIds: course } });
    if (leaving.length) await User.updateMany({ _id: { $in: leaving } }, { $pull: { courseIds: old } });
    const event = (kind, c) => (studentId) => ({ organizationId, studentId, kind, courseId: c, byUserId: user._id });
    await StudentAssignment.insertMany([...joining.map(event("course_added", course)), ...leaving.map(event("course_removed", old))]);
    result.coursesAdded = joining.length;
    result.coursesRemoved = leaving.length;
    changes += joining.length + leaving.length;
  }

  if (teacherId !== undefined) {
    const [teacher] = teacherId ? await assertOrgUsers([teacherId], organizationId, "teacher", { roles: ["teacher"] }) : [null];
    const changing = students.filter((s) => String(s.assignedTeacher || "") !== String(teacher || ""));
    if (changing.length) await User.updateMany({ _id: { $in: changing.map((s) => s._id) } }, { $set: { assignedTeacher: teacher || null } });
    result.teacherChanged = changing.length;
    changes += changing.length;
    await StudentAssignment.insertMany(changing.map((s) => ({
      organizationId, studentId: s._id, kind: teacher ? "teacher_set" : "teacher_cleared",
      teacherId: teacher || undefined, previousTeacherId: s.assignedTeacher || undefined, byUserId: user._id,
    })));
  }

  if (changes) await logActivity(user._id, organizationId, "students_assigned", `${changes} student assignment change(s)`, req.ip);
  res.json(result);
}));

router.get("/:id/assignments", asyncHandler(async (req, res) => {
  const { user } = req;
  assertDirectoryAccess(user);
  if (!isObjectId(req.params.id)) throw httpError(404, "Student not found");
  await assertVisibleStudents(user, [req.params.id]);
  res.json(await assignmentHistory(user.organizationId, req.params.id));
}));

module.exports = router;
