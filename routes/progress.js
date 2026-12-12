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
const { accountStatus } = require("../utils/academy/fees");
const { visibleStudentIds, loadStudent, studentProgress, pendingRecoveries, recordMakeup, note } = require("../utils/academy/progress");
const Lecture = require("../models/Lecture");
const { progressWorkbook } = require("../utils/academy/progressExport");
const { mcqProgress } = require("../utils/mcq/progress");
const { assertCanEditCourse, batchScope } = require("../utils/academy/courseAccess");
const { coveredIds } = require("../utils/academy/progress");
const { lectureAttendanceHistory, ROW_STATUSES } = require("../utils/academy/lectureAttendanceHistory");
const { currentConnection } = require("../utils/tenancy");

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

// Day number and the day-wise details of a topic, from a create, edit or bulk row. Only fields sent are returned.
function topicDetails(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.day !== undefined) {
    const day = body.day === "" || body.day === null || body.day === undefined ? null : Number(body.day);
    if (day !== null && (!Number.isInteger(day) || day < 1 || day > 1000)) throw httpError(400, "Day must be a whole number from 1 to 1000");
    out.day = day;
  }
  for (const [field, label] of [["description", "Description"], ["objectives", "Learning objectives"], ["assignment", "Practical assignment"]]) {
    if (!partial || body[field] !== undefined) out[field] = optionalText(body[field], label, 2000);
  }
  return out;
}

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
    ...topicDetails(req.body),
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
  Object.assign(topic, topicDetails(req.body, { partial: true }));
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

// Many topics at once, from the Bulk Add Syllabus box: topics: [{ subject, title, day? }]. A topic the course
// already has (same module and title, ignoring case and spacing) or that repeats in the paste is skipped,
// so importing the same syllabus twice adds nothing; new topics go after the existing ones.
// ponytail: two imports sent at the same instant could both add a topic; a unique index on normalized
// module+title would close that if it ever matters.
const MAX_IMPORT = 2000;
const tidy = (s) => String(s ?? "").trim().replace(/\s+/g, " ");
const sameText = (s) => tidy(s).toLowerCase();

router.post("/courses/:courseId/topics/bulk", staffOnly, asyncHandler(async (req, res) => {
  const course = await loadCourse(req);
  await assertCanEditCourse(req.user, course);
  const rows = req.body.topics;
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_IMPORT) throw httpError(400, `Send between 1 and ${MAX_IMPORT} topics`);
  const { organizationId } = req.user;
  const existing = await CourseTopic.find({ organizationId, courseId: course._id, isActive: true }).select("subject title order").lean();
  const seen = new Set(existing.map((t) => `${sameText(t.subject)}|${sameText(t.title)}`));
  let order = existing.reduce((max, t) => Math.max(max, t.order + 1), 0);
  const added = [];
  const skipped = [];
  rows.forEach((row, i) => {
    const subject = tidy(row?.subject);
    const title = tidy(row?.title);
    const key = `${subject.toLowerCase()}|${title.toLowerCase()}`;
    const reason = !title ? "The topic is empty" : title.length > 300 ? "The topic is longer than 300 characters"
      : subject.length > 200 ? "The module name is longer than 200 characters" : seen.has(key) ? "Already in the syllabus" : "";
    if (reason) return skipped.push({ row: i + 1, subject, title, reason });
    let details;
    try { details = topicDetails(row || {}); } catch (err) { return skipped.push({ row: i + 1, subject, title, reason: err.message }); }
    seen.add(key);
    added.push({ organizationId, courseId: course._id, subject, title, order: order++, ...details });
  });
  if (added.length) {
    const session = await currentConnection().startSession();
    try {
      await session.withTransaction(() => CourseTopic.insertMany(added, { session }));
    } finally {
      await session.endSession();
    }
    await logActivity(req.user._id, organizationId, "syllabus_import", `Added ${added.length} topics to ${course.title}`);
  }
  res.status(added.length ? 201 : 200).json({ added: added.length, skipped });
}));

// The syllabus order: ids lists every topic of the course in its new order. Moving a module moves its topics.
router.put("/courses/:courseId/topics/order", staffOnly, asyncHandler(async (req, res) => {
  const course = await loadCourse(req);
  await assertCanEditCourse(req.user, course);
  const { ids } = req.body;
  const filter = { organizationId: req.user.organizationId, courseId: course._id, isActive: true };
  const count = await CourseTopic.countDocuments(filter);
  const stale = () => httpError(400, "The syllabus changed. Reload the page and try again.");
  if (!Array.isArray(ids) || ids.length !== count || new Set(ids.map(String)).size !== count || ids.some((id) => !isObjectId(String(id)))) throw stale();
  if (await CourseTopic.countDocuments({ ...filter, _id: { $in: ids } }) !== count) throw stale();
  await CourseTopic.bulkWrite(ids.map((id, order) => ({ updateOne: { filter: { ...filter, _id: id }, update: { $set: { order } } } })));
  res.json({ message: "Order saved" });
}));

// Renames a module (every topic with that module name); renaming it to another module's name merges them.
router.put("/courses/:courseId/modules", staffOnly, asyncHandler(async (req, res) => {
  const course = await loadCourse(req);
  await assertCanEditCourse(req.user, course);
  const from = optionalText(req.body.from, "Module", 200);
  const to = requiredText(req.body.to, "Module name", 200);
  const done = await CourseTopic.updateMany({ organizationId: req.user.organizationId, courseId: course._id, isActive: true, subject: from }, { $set: { subject: to } });
  if (!done.matchedCount) throw httpError(404, "Module not found");
  res.json({ message: "Module renamed" });
}));

// Removes a module: its topics leave the syllabus, as removing them one by one would; records of them stay.
router.delete("/courses/:courseId/modules", staffOnly, asyncHandler(async (req, res) => {
  const course = await loadCourse(req);
  await assertCanEditCourse(req.user, course);
  const name = optionalText(req.query.name, "Module", 200);
  const done = await CourseTopic.updateMany({ organizationId: req.user.organizationId, courseId: course._id, isActive: true, subject: name }, { $set: { isActive: false } });
  if (!done.matchedCount) throw httpError(404, "Module not found");
  await logActivity(req.user._id, req.user.organizationId, "syllabus_module_removed", `Removed module "${name || "No module"}" (${done.modifiedCount} topics) from ${course.title}`);
  res.json({ message: "Module removed" });
}));

// ---- Batch syllabus progress ----
// What a batch has been taught: the lectures of that batch and the topics a teacher ticked for it.
// Each batch's record is its own, so one batch never changes another's progress.

async function loadBatchFor(req) {
  if (!isObjectId(req.params.batchId)) throw httpError(404, "Batch not found");
  const { user } = req;
  const base = { _id: req.params.batchId, organizationId: user.organizationId, isActive: true };
  let batch = await Batch.findOne({ ...base, ...batchScope(user) }).select("batchName courseId syllabusDone").lean();
  // A teacher also reaches a batch they've been given a lecture in.
  if (!batch && user.role === "teacher" && await Lecture.exists({ organizationId: user.organizationId, batchId: base._id, teacherId: user._id, isActive: true })) {
    batch = await Batch.findOne(base).select("batchName courseId syllabusDone").lean();
  }
  if (!batch) throw httpError(404, "Batch not found");
  return batch;
}

router.get("/batches/:batchId/syllabus", staffOnly, asyncHandler(async (req, res) => {
  const batch = await loadBatchFor(req);
  const { organizationId } = req.user;
  const [topics, lectures, today, markers] = await Promise.all([
    CourseTopic.find({ organizationId, courseId: batch.courseId, isActive: true }).select("subject title order").sort({ order: 1, createdAt: 1 }).lean(),
    Lecture.find({ organizationId, batchId: batch._id, isActive: true, status: { $ne: "cancelled" } })
      .select("title date startTime status teacherId topicId coveredTopics customTopics").populate("teacherId", "firstName lastName").sort({ date: 1, startTime: 1 }).limit(2000).lean(),
    getOrgToday(organizationId),
    User.find({ _id: { $in: (batch.syllabusDone || []).map((d) => d.markedBy).filter(Boolean) } }).select("firstName lastName").lean(),
  ]);
  const names = new Map(markers.map((u) => [String(u._id), `${u.firstName || ""} ${u.lastName || ""}`.trim()]));
  res.json({
    batch: { _id: batch._id, batchName: batch.batchName, courseId: batch.courseId },
    topics,
    done: (batch.syllabusDone || []).map((d) => ({ topicId: d.topicId, markedAt: d.markedAt, markedBy: names.get(String(d.markedBy)) || "" })),
    // A lecture has taught its topics once it has been held: completed, running, or its date has come.
    lectures: lectures.map(({ coveredTopics, topicId, ...l }) => ({
      ...l, topicIds: coveredIds({ coveredTopics, topicId }).map(String), taught: l.status !== "scheduled" || l.date <= today,
    })),
  });
}));

// Ticks (done: true) or unticks topics for this batch: one topic, or a whole module's.
router.put("/batches/:batchId/syllabus", staffOnly, asyncHandler(async (req, res) => {
  const batch = await loadBatchFor(req);
  const { topicIds, done } = req.body;
  if (!Array.isArray(topicIds) || !topicIds.length || topicIds.length > MAX_IMPORT || topicIds.some((id) => !isObjectId(String(id)))) throw httpError(400, "Choose topics");
  const ids = [...new Set(topicIds.map(String))];
  if (done) {
    const found = await CourseTopic.countDocuments({ _id: { $in: ids }, organizationId: req.user.organizationId, courseId: batch.courseId, isActive: true });
    if (found !== ids.length) throw httpError(400, "Choose topics from this batch's course");
    // Each topic is added only if it isn't ticked already, so a double click adds it once.
    await Batch.bulkWrite(ids.map((id) => ({
      updateOne: { filter: { _id: batch._id, "syllabusDone.topicId": { $ne: id } }, update: { $push: { syllabusDone: { topicId: id, markedBy: req.user._id, markedAt: new Date() } } } },
    })));
  } else {
    await Batch.updateOne({ _id: batch._id }, { $pull: { syllabusDone: { topicId: { $in: ids } } } });
  }
  await logActivity(req.user._id, req.user.organizationId, "batch_syllabus", `${done ? "Ticked" : "Unticked"} ${ids.length} topic(s) for ${batch.batchName}`);
  res.json({ message: "Saved" });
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
  return { student, ...progress, dailyAttendance: attendance, fees: { ...fees, status: accountStatus(invoices) }, mcq };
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

// Lecture-wise attendance reconciled with daily attendance. Query: from, to, batchId, courseId,
// status (attended | absent | rejected | pending | review), page, limit.
function historyFilters(query) {
  const id = (v) => (isObjectId(String(v ?? "")) ? String(v) : undefined);
  const status = String(query.status ?? "");
  if (status && !ROW_STATUSES.includes(status)) throw httpError(400, `status must be one of: ${ROW_STATUSES.join(", ")}`);
  return { ...range(query), batchId: id(query.batchId), courseId: id(query.courseId), status: status || undefined, page: query.page, limit: query.limit };
}

router.get("/me/lecture-attendance", allowRoles("student"), asyncHandler(async (req, res) => {
  res.json(await lectureAttendanceHistory(req.user.organizationId, req.user._id, historyFilters(req.query)));
}));

router.get("/students/:id/lecture-attendance", staffOnly, asyncHandler(async (req, res) => {
  const student = await loadStudent(req.user, req.params.id);
  res.json(await lectureAttendanceHistory(req.user.organizationId, student._id, historyFilters(req.query)));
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
