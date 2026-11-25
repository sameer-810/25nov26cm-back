const express = require("express");
const Batch = require("../models/Batch");
const Course = require("../models/Course");
const CourseTopic = require("../models/CourseTopic");
const StudentTopic = require("../models/StudentTopic");
const Attendance = require("../models/Attendance");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidDateString } = require("../utils/dates");
const { getOrgToday } = require("../utils/orgTime");
const { logActivity } = require("../utils/activityLogger");
const { requireAcademy, allowRoles, optionalText, requiredText, dateOrEmpty } = require("../utils/academy/access");
const { studentInvoices } = require("../utils/academy/studentRecords");
const { visibleStudentIds, loadStudent, studentProgress, pendingRecoveries, recordMakeup, note } = require("../utils/academy/progress");
const Lecture = require("../models/Lecture");
const { progressWorkbook } = require("../utils/academy/progressExport");
const { mcqProgress } = require("../utils/mcq/progress");
const { assertCanEditCourse } = require("../utils/academy/courseAccess");

// Lecture-wise student progress. The Student Progress permission is checked in authMiddleware;
// which students a person sees is decided by visibleStudentIds (utils/academy/progress.js).
const router = express.Router();
router.use(authMiddleware, requireAcademy("lectures"));

const staffOnly = allowRoles("org_admin", "manager", "teacher");
const range = (query) => {
  const out = { from: dateOrEmpty(query.from, "From date"), to: dateOrEmpty(query.to, "To date") };
  if (out.from && out.to && out.to < out.from) throw httpError(400, "To date must be on or after From date");
  return out;
};

// ---- Syllabus ----

async function loadCourse(req) {
  if (!isObjectId(req.params.courseId)) throw httpError(404, "Course not found");
  const course = await Course.findOne({ _id: req.params.courseId, organizationId: req.user.organizationId, isActive: true }).lean();
  if (!course) throw httpError(404, "Course not found");
  return course;
}

router.get("/courses/:courseId/topics", staffOnly, asyncHandler(async (req, res) => {
  const course = await loadCourse(req);
  res.json(await CourseTopic.find({ organizationId: req.user.organizationId, courseId: course._id, isActive: true }).sort({ order: 1, createdAt: 1 }).lean());
}));

router.post("/courses/:courseId/topics", staffOnly, asyncHandler(async (req, res) => {
  const course = await loadCourse(req);
  await assertCanEditCourse(req.user, course);
  const order = Number.isInteger(req.body.order) ? req.body.order : await CourseTopic.countDocuments({ courseId: course._id, isActive: true });
  const topic = await CourseTopic.create({
    organizationId: req.user.organizationId, courseId: course._id,
    title: requiredText(req.body.title, "Topic", 300), subject: optionalText(req.body.subject, "Subject or module", 200), order,
  });
  res.status(201).json(topic);
}));

async function loadTopic(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Topic not found");
  const topic = await CourseTopic.findOne({ _id: req.params.id, organizationId: req.user.organizationId, isActive: true });
  if (!topic) throw httpError(404, "Topic not found");
  // Changing a topic changes its course's syllabus, so the same people may do it.
  const course = await Course.findOne({ _id: topic.courseId, organizationId: req.user.organizationId }).select("createdBy").lean();
  if (!course) throw httpError(404, "Topic not found");
  await assertCanEditCourse(req.user, course);
  return topic;
}

router.put("/topics/:id", staffOnly, asyncHandler(async (req, res) => {
  const topic = await loadTopic(req);
  if (req.body.title !== undefined) topic.title = requiredText(req.body.title, "Topic", 300);
  if (req.body.subject !== undefined) topic.subject = optionalText(req.body.subject, "Subject or module", 200);
  if (Number.isInteger(req.body.order)) topic.order = req.body.order;
  await topic.save();
  res.json(topic);
}));

// Removing a topic hides it from the syllabus; students' records of it stay.
router.delete("/topics/:id", staffOnly, asyncHandler(async (req, res) => {
  const topic = await loadTopic(req);
  topic.isActive = false;
  await topic.save();
  res.json({ message: "Topic removed" });
}));

// ---- Progress ----

async function attendanceSummary(organizationId, studentId, { from, to }) {
  const filter = { organizationId, userId: studentId };
  if (from || to) filter.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  const rows = await Attendance.find(filter).select("status").lean();
  return rows.reduce((all, r) => ({ ...all, [r.status]: (all[r.status] || 0) + 1 }), { total: rows.length });
}

// forStudent: the student is reading their own record, so unpublished MCQ marks stay hidden.
async function fullProgress(organizationId, student, dates, forStudent = false) {
  const [progress, attendance, invoices, mcq] = await Promise.all([
    studentProgress(organizationId, student._id, dates),
    attendanceSummary(organizationId, student._id, dates),
    studentInvoices(organizationId, student._id),
    mcqProgress(organizationId, student._id, { ...dates, forStudent }),
  ]);
  const fees = invoices.reduce((all, i) => ({ billed: all.billed + i.amountMinor, paid: all.paid + i.paidMinor, balance: all.balance + i.balanceMinor }), { billed: 0, paid: 0, balance: 0 });
  return { student, ...progress, dailyAttendance: attendance, fees, mcq };
}

router.get("/me", allowRoles("student"), asyncHandler(async (req, res) => {
  const student = await loadStudent(req.user, req.user._id);
  res.json(await fullProgress(req.user.organizationId, student, range(req.query), true));
}));

// The students this person may follow, optionally one batch, with each one's headline numbers.
router.get("/students", staffOnly, asyncHandler(async (req, res) => {
  const visible = await visibleStudentIds(req.user);
  const filter = { organizationId: req.user.organizationId, role: "student", ...(visible ? { _id: { $in: visible } } : {}) };
  if (isObjectId(String(req.query.batchId ?? ""))) {
    const batch = await Batch.findOne({ _id: String(req.query.batchId), organizationId: req.user.organizationId }).select("students").lean();
    filter._id = { $in: (batch?.students || []).filter((id) => !visible || visible.some((v) => String(v) === String(id))) };
  }
  const students = await User.find(filter).select("firstName lastName username userId isActive").sort({ firstName: 1 }).limit(1000).lean();
  const counts = await StudentTopic.aggregate([
    { $match: { organizationId: req.user.organizationId, studentId: { $in: students.map((s) => s._id) } } },
    { $group: { _id: { s: "$studentId", st: "$status" }, n: { $sum: 1 } } },
  ]);
  const of = (id, st) => counts.find((c) => String(c._id.s) === String(id) && c._id.st === st)?.n || 0;
  res.json(students.map((s) => ({ ...s, completed: of(s._id, "completed"), pending: of(s._id, "pending") })));
}));

router.get("/students/:id", staffOnly, asyncHandler(async (req, res) => {
  const student = await loadStudent(req.user, req.params.id);
  res.json(await fullProgress(req.user.organizationId, student, range(req.query)));
}));

// ---- Recovery: topics students missed, taught to them later ----

// Pending recovery topics of the students this person may follow, optionally one batch or student.
router.get("/recovery", staffOnly, asyncHandler(async (req, res) => {
  let ids = await visibleStudentIds(req.user);
  if (isObjectId(String(req.query.studentId ?? ""))) {
    const student = await loadStudent(req.user, req.query.studentId);
    ids = [student._id];
  }
  const batchId = isObjectId(String(req.query.batchId ?? "")) ? String(req.query.batchId) : undefined;
  res.json(await pendingRecoveries(req.user.organizationId, ids, { batchId }));
}));

// Body: { date, startTime, durationMinutes, topicTaught, notes }. Records the recovery session for this
// one student's missed topic and completes it; the original absence and lecture stay as they were.
router.post("/recovery/:topicId", staffOnly, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.topicId)) throw httpError(404, "Topic not found");
  const topic = await StudentTopic.findOne({ _id: req.params.topicId, organizationId: req.user.organizationId });
  if (!topic) throw httpError(404, "Topic not found");
  await loadStudent(req.user, topic.studentId);
  const lecture = await Lecture.findOne({ _id: topic.originalLectureId, organizationId: req.user.organizationId });
  if (!lecture) throw httpError(404, "The original lecture no longer exists");
  const makeup = await recordMakeup(lecture, topic.studentId, req.body, req.user);
  await logActivity(req.user._id, req.user.organizationId, "lecture_makeup_recorded", `${lecture.title} (${lecture.date}) recovered on ${makeup.date}`, req.ip);
  res.status(201).json(makeup);
}));

// A teacher confirms or reopens a topic by hand. History keeps who did it and why.
router.put("/student-topics/:id", staffOnly, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Topic not found");
  const topic = await StudentTopic.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!topic) throw httpError(404, "Topic not found");
  await loadStudent(req.user, topic.studentId);
  const status = req.body.status;
  if (!["completed", "pending"].includes(status)) throw httpError(400, "Status must be completed or pending");
  const reason = String(req.body.note || "").trim();
  if (!reason) throw httpError(400, "Add a note explaining the change");
  if (status === "completed") {
    const date = req.body.completedDate || await getOrgToday(req.user.organizationId);
    if (!isValidDateString(date) || date < topic.originalDate) throw httpError(400, "The completion date must be on or after the lecture date");
    Object.assign(topic, { status, completedDate: date, completedVia: "manual", completedLectureId: null });
  } else {
    Object.assign(topic, { status, completedDate: "", completedVia: "", completedLectureId: null });
  }
  topic.history.push(note(req.user, status === "completed" ? "completed" : "reopened", `By hand: ${reason}`));
  await topic.save();
  await logActivity(req.user._id, req.user.organizationId, "student_progress_updated", `${topic.topicTitle}: ${status} — ${reason}`.slice(0, 500), req.ip);
  res.json(topic);
}));

// Excel: one student (studentId) or a whole batch (batchId), limited to the date range.
router.get("/export.xlsx", staffOnly, asyncHandler(async (req, res) => {
  const dates = range(req.query);
  let students;
  let title;
  if (isObjectId(String(req.query.studentId ?? ""))) {
    students = [await loadStudent(req.user, req.query.studentId)];
    title = `${students[0].firstName} ${students[0].lastName}`;
  } else if (isObjectId(String(req.query.batchId ?? ""))) {
    const batch = await Batch.findOne({ _id: String(req.query.batchId), organizationId: req.user.organizationId }).select("batchName students").lean();
    if (!batch) throw httpError(404, "Batch not found");
    const visible = await visibleStudentIds(req.user);
    const ids = batch.students.filter((id) => !visible || visible.some((v) => String(v) === String(id)));
    students = await User.find({ _id: { $in: ids }, role: "student" }).select("firstName lastName username userId").sort({ firstName: 1 }).lean();
    title = batch.batchName;
  } else throw httpError(400, "Choose a student or a batch");

  const rows = [];
  for (const s of students) rows.push({ student: s, ...(await studentProgress(req.user.organizationId, s._id, dates)) });
  const workbook = progressWorkbook(rows, { title, ...dates });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="progress-${title.replace(/[^A-Za-z0-9]+/g, "-")}.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
}));

module.exports = router;
