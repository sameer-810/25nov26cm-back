const express = require("express");
const Lecture = require("../models/Lecture");
const Batch = require("../models/Batch");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { assertOrgUsers } = require("../utils/refs");
const { holdsRole } = require("../utils/roles");
const { cleanRecipients, recipientChoices, shareContent, revokeContent, listShares } = require("../utils/sharing");
const { isValidDateString, time12 } = require("../utils/dates");
const { notifyMultiple } = require("../utils/notifier");
const { requireAcademy, allowRoles, optionalText, requiredText, oneOf, dateOrEmpty } = require("../utils/academy/access");
const { studentLectures, studentLecture, dateRange, LECTURE_VIEW } = require("../utils/academy/studentRecords");
const LectureAttendance = require("../models/LectureAttendance");
const { markAttendance, recordMakeup, lectureStudentIds, checkInsFor, coveredIds, resyncLectureTopics } = require("../utils/academy/progress");
const { teaching, saveWithoutClash, settleTimerLecture } = require("../utils/academy/lectureRecords");
const { logActivity } = require("../utils/activityLogger");
const { getOrgToday } = require("../utils/orgTime");

const router = express.Router();
const STATUSES = Lecture.schema.path("status").enumValues;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

router.use(authMiddleware, requireAcademy("lectures"), allowRoles("org_admin", "manager", "teacher", "student"));

const staffOnly = allowRoles("org_admin", "manager", "teacher");

// Staff queries start here. An admin reaches every lecture; a teacher the lectures they teach;
// a manager the lectures they scheduled.
const scope = (user) => ({
  organizationId: user.organizationId,
  isActive: true,
  ...(user.role === "teacher" ? { teacherId: user._id } : {}),
  ...(user.role === "manager" ? { createdBy: user._id } : {}),
});

async function loadLecture(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Lecture not found");
  const lecture = await Lecture.findOne({ _id: req.params.id, ...scope(req.user) });
  if (!lecture) throw httpError(404, "Lecture not found");
  return settleTimerLecture(lecture);
}

// The assistant's draft can only name a batch, so a name is accepted as well as an id.
async function loadBatch(body, user) {
  const filter = { organizationId: user.organizationId, isActive: true, ...(user.role === "teacher" ? { teacherId: user._id } : {}) };
  const name = optionalText(body.batchName, "Batch", 200);
  if (name) {
    const found = await Batch.find({ ...filter, batchName: name }).collation({ locale: "en", strength: 2 }).select("teacherId students").limit(2);
    if (found.length !== 1) throw httpError(400, found.length ? `More than one batch is called ${name}` : `No batch is called ${name}`);
    return found[0];
  }
  if (!isObjectId(String(body.batchId ?? ""))) throw httpError(400, "Choose a batch");
  const batch = await Batch.findOne({ ...filter, _id: String(body.batchId) }).select("teacherId students");
  if (!batch) throw httpError(400, "Choose one of your organization's active batches");
  return batch;
}

function schedule(lecture, body) {
  const date = body.date ?? lecture.date;
  const startTime = body.startTime ?? lecture.startTime;
  const endTime = body.endTime ?? lecture.endTime;
  if (!isValidDateString(date)) throw httpError(400, "Date must be a valid YYYY-MM-DD date");
  if (!TIME.test(startTime) || !TIME.test(endTime)) throw httpError(400, "Times must be HH:MM");
  if (endTime <= startTime) throw httpError(400, "End time must be after start time");
  return { date, startTime, endTime };
}

// Offered to admins and managers when choosing who teaches.
router.get("/teachers", allowRoles("org_admin", "manager"), asyncHandler(async (req, res) => {
  res.json(await User.find({ organizationId: req.user.organizationId, ...holdsRole(["teacher", "org_admin"]), isActive: true })
    .select("firstName lastName role").sort({ firstName: 1 }).limit(500).lean());
}));

// ---- Sharing a lecture with colleagues (view only). Recipients open it under /api/shared. ----
router.get("/share-recipients", staffOnly, asyncHandler(async (req, res) => {
  res.json(await recipientChoices(req.user));
}));

router.get("/:id/shares", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  res.json(await listShares("lecture", lecture._id));
}));

router.post("/:id/shares", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  const recipients = await cleanRecipients(req.user, req.body.recipientIds);
  res.status(201).json(await shareContent(req, { kind: "lecture", item: lecture, title: lecture.title, recipients, permission: "view" }));
}));

router.delete("/:id/shares/:recipientId", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  await revokeContent(req, { kind: "lecture", item: lecture, title: lecture.title, recipientId: req.params.recipientId });
  res.json(await listShares("lecture", lecture._id));
}));

router.get("/", asyncHandler(async (req, res) => {
  const { query, user } = req;
  const range = { from: dateOrEmpty(query.from, "From date"), to: dateOrEmpty(query.to, "To date") };
  if (user.role === "student") return res.json(await studentLectures(user.organizationId, user._id, range));

  const filter = { ...scope(user), ...dateRange(range) };
  if (isObjectId(String(query.batchId ?? ""))) filter.batchId = String(query.batchId);
  if (user.role !== "teacher" && isObjectId(String(query.teacherId ?? ""))) filter.teacherId = String(query.teacherId);
  if (STATUSES.includes(query.status)) filter.status = query.status;
  res.json(await Lecture.find(filter).populate(LECTURE_VIEW).sort({ date: 1, startTime: 1 }).limit(500).lean());
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const { user } = req;
  if (user.role === "student") {
    const lecture = isObjectId(req.params.id) ? await studentLecture(user.organizationId, user._id, req.params.id) : null;
    if (!lecture) throw httpError(404, "Lecture not found");
    return res.json(lecture);
  }
  const lecture = await loadLecture(req);
  res.json(await lecture.populate(LECTURE_VIEW));
}));

async function teacherFor(body, batch, user) {
  if (user.role === "teacher") return user._id;
  const [teacherId] = await assertOrgUsers(String(body.teacherId || batch.teacherId), user.organizationId, "teacherId", { roles: ["teacher", "org_admin"] });
  return teacherId;
}

router.post("/", staffOnly, asyncHandler(async (req, res) => {
  const { body, user } = req;
  const batch = await loadBatch(body, user);
  const lecture = new Lecture({
    organizationId: user.organizationId,
    batchId: batch._id,
    teacherId: await teacherFor(body, batch, user),
    title: requiredText(body.title, "Title", 200),
    ...schedule({}, body),
    room: optionalText(body.room, "Room or link", 300),
    notes: optionalText(body.notes, "Notes", 2000),
    ...(await teaching(body, batch._id, user.organizationId, { user })),
    eligibleStudents: batch.students,
    createdBy: user._id,
  });
  lecture.$locals.allowRepeatTopic = body.allowRepeatTopic === true;
  await saveWithoutClash(lecture);

  const told = [...batch.students, lecture.teacherId].map(String).filter((id) => id !== String(user._id));
  if (told.length) {
    await notifyMultiple([...new Set(told)], user.organizationId, "lecture", "New lecture", `${lecture.title} on ${lecture.date} at ${time12(lecture.startTime)}`, lecture._id);
  }
  res.status(201).json(lecture);
}));

router.put("/:id", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  const { body, user } = req;
  if (body.batchId !== undefined || body.batchName !== undefined) {
    const batch = await loadBatch(body, user);
    if (String(batch._id) !== String(lecture.batchId)) {
      if (await LectureAttendance.exists({ lectureId: lecture._id })) throw httpError(400, "Attendance is already marked for this lecture, so its batch can't change");
      lecture.batchId = batch._id;
      lecture.eligibleStudents = batch.students;
    }
  }
  if (body.teacherId !== undefined) {
    if (user.role === "teacher") throw httpError(403, "Only an admin or manager can change the teacher");
    const [teacherId] = await assertOrgUsers(body.teacherId, user.organizationId, "teacherId", { roles: ["teacher", "org_admin"] });
    if (!teacherId) throw httpError(400, "Choose a teacher");
    lecture.teacherId = teacherId;
  }
  Object.assign(lecture, schedule(lecture, body));
  if (body.title !== undefined) lecture.title = requiredText(body.title, "Title", 200);
  if (body.room !== undefined) lecture.room = optionalText(body.room, "Room or link", 300);
  if (body.notes !== undefined) lecture.notes = optionalText(body.notes, "Notes", 2000);
  if (body.status !== undefined) {
    const status = oneOf(body.status, STATUSES, "status");
    // In progress means a Time Tracking timer is running for it: only the timer starts or completes it.
    if (status !== "cancelled" && (status === "in_progress") !== (lecture.status === "in_progress")) {
      throw httpError(400, "A lecture is in progress only while its Time Tracking timer runs. Stop the timer to complete it.");
    }
    lecture.status = status;
  }
  const before = coveredIds(lecture).map(String);
  Object.assign(lecture, await teaching(body, lecture.batchId, user.organizationId, { user, previous: lecture.coveredTopics || [] }));
  const changed = lecture.modifiedPaths().filter((p) => !p.includes("."));
  lecture.$locals.allowRepeatTopic = body.allowRepeatTopic === true;
  await saveWithoutClash(lecture);
  if (changed.length) await logActivity(user._id, lecture.organizationId, "lecture_updated", `${lecture.title} on ${lecture.date}: changed ${changed.join(", ")}`, req.ip);
  const after = coveredIds(lecture).map(String);
  if (before.length !== after.length || before.some((id, i) => id !== after[i])) await resyncLectureTopics(lecture, before, user);
  res.json(await lecture.populate(LECTURE_VIEW));
}));

// The lecture's students (those in the batch when it was made) with their check-in that day,
// their attendance for this lecture and any make-up. A check-in alone is "pending": the teacher decides.
router.get("/:id/attendance", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  const ids = await lectureStudentIds(lecture);
  const [students, batch, records, checkIns] = await Promise.all([
    User.find({ _id: { $in: ids }, organizationId: lecture.organizationId }).select("firstName lastName username userId photoUrl").sort({ firstName: 1 }).lean(),
    Batch.findById(lecture.batchId).select("batchName").lean(),
    LectureAttendance.find({ lectureId: lecture._id }).populate("markedBy", "firstName lastName").lean(),
    checkInsFor(lecture, ids),
  ]);
  const of = (id, kind) => records.find((r) => String(r.studentId) === String(id) && r.kind === kind);
  res.json({
    today: await getOrgToday(lecture.organizationId),
    lecture: await lecture.populate(LECTURE_VIEW),
    students: students.map((s) => {
      const regular = of(s._id, "regular");
      const makeup = of(s._id, "makeup");
      const checkIn = checkIns.get(String(s._id)) || null;
      return {
        student: s,
        batchName: batch?.batchName || "",
        checkIn,
        status: regular?.status || (checkIn ? "pending" : null),
        method: regular?.method || "",
        markedBy: regular?.markedBy || null,
        markedAt: regular?.markedAt || regular?.updatedAt || null,
        changes: regular?.changes || [],
        makeup: makeup ? { date: makeup.date, notes: makeup.notes, startTime: makeup.startTime, durationMinutes: makeup.durationMinutes, topicTaught: makeup.topicTaught, by: makeup.markedBy } : null,
      };
    }),
  });
}));

// Body: { records: [{ studentId, status: "present" | "absent" | "rejected" }] }. Rejected is the
// teacher denying a student's check-in; the check-in itself is never changed.
router.post("/:id/attendance", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  await markAttendance(lecture, req.body.records, req.user);
  const count = (s) => req.body.records.filter((r) => r.status === s).length;
  await logActivity(req.user._id, lecture.organizationId, "lecture_attendance_marked", `${lecture.title} on ${lecture.date}: ${count("present")} present, ${count("absent")} absent, ${count("rejected")} check-ins denied`, req.ip);
  res.json({ message: "Attendance saved" });
}));

// Body: { studentId, date, startTime, durationMinutes, topicTaught, notes }. The student was taught the missed topic later.
router.post("/:id/makeup", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  const makeup = await recordMakeup(lecture, req.body.studentId, req.body, req.user);
  await logActivity(req.user._id, lecture.organizationId, "lecture_makeup_recorded", `${lecture.title} (${lecture.date}) made up on ${makeup.date}`, req.ip);
  res.status(201).json(makeup);
}));

router.delete("/:id", staffOnly, asyncHandler(async (req, res) => {
  const lecture = await loadLecture(req);
  lecture.isActive = false;
  await lecture.save();
  res.json({ message: "Lecture deleted" });
}));

module.exports = router;
