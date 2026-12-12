const mongoose = require("mongoose");
const Batch = require("../../models/Batch");
const CourseTopic = require("../../models/CourseTopic");
const Lecture = require("../../models/Lecture");
const LectureAttendance = require("../../models/LectureAttendance");
const Attendance = require("../../models/Attendance");
const StudentTopic = require("../../models/StudentTopic");
const User = require("../../models/User");
const { httpError, isObjectId } = require("../identity");
const { isValidDateString } = require("../dates");
const { getOrgToday } = require("../orgTime");
const { can } = require("../permissions");

const nameOf = (user) => `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "";
const note = (user, action, text = "") => ({ action, note: String(text).slice(0, 500), byUserId: user._id, byName: nameOf(user), at: new Date() });
// The syllabus topics a lecture covered: its list, or the one topic of a lecture saved before lectures had several.
const coveredIds = (lecture) => (lecture.coveredTopics?.length ? lecture.coveredTopics.map((c) => c.topicId) : lecture.topicId ? [lecture.topicId] : []);
const keysOf = (lecture, ids = coveredIds(lecture)) => (ids.length ? ids.map((id) => `topic:${id}`) : [`lecture:${lecture._id}`]);

// What a lecture gives each student who attends: one record per syllabus topic it covered (topic:<id>,
// so a topic is completed once however many lectures teach it), or one for the lecture itself.
async function lectureTopics(lecture) {
  const ids = coveredIds(lecture);
  if (!ids.length) return [{ key: `lecture:${lecture._id}`, topicId: null, title: lecture.title, subject: lecture.subject || "" }];
  const found = new Map((await CourseTopic.find({ _id: { $in: ids } }).select("title subject").lean()).map((t) => [String(t._id), t]));
  return ids.map((id) => {
    const t = found.get(String(id));
    return { key: `topic:${id}`, topicId: id, title: t?.title || lecture.title, subject: t?.subject || lecture.subject || "" };
  });
}

// ---- Who sees which students ----

// Admins and managers see every student; teachers see the students of the batches they teach
// and the students assigned to them, unless they have the All Student Progress permission.
// A teacher's own students: those in the batches they teach, and those assigned to them.
async function teacherStudentIds(user) {
  const [batchStudents, assigned] = await Promise.all([
    Batch.find({ organizationId: user.organizationId, teacherId: user._id, isActive: true }).distinct("students"),
    User.find({ organizationId: user.organizationId, role: "student", assignedTeacher: user._id }).distinct("_id"),
  ]);
  return [...batchStudents, ...assigned];
}

async function visibleStudentIds(user) {
  if (user.role === "student") return [user._id];
  if (user.role === "org_admin" || user.role === "manager" || can(user, "allStudentProgress")) return null; // everyone in the organization
  if (user.role !== "teacher") return [];
  return teacherStudentIds(user);
}

async function loadStudent(user, studentId) {
  if (!isObjectId(String(studentId))) throw httpError(404, "Student not found");
  const student = await User.findOne({ _id: String(studentId), organizationId: user.organizationId, role: "student" })
    .select("firstName lastName username email userId phone photoUrl isActive createdAt").lean();
  if (!student) throw httpError(404, "Student not found");
  const visible = await visibleStudentIds(user);
  if (visible && !visible.some((id) => String(id) === String(student._id))) throw httpError(404, "Student not found");
  return student;
}

// ---- Marking a lecture ----

async function syncTopic(lecture, batch, studentId, present, user, { key, topicId, title, subject }) {
  const base = {
    organizationId: lecture.organizationId, studentId, courseId: batch.courseId || null, batchId: lecture.batchId,
    topicKey: key, topicId, topicTitle: title, subject,
    originalLectureId: lecture._id, originalDate: lecture.date, lecturerId: lecture.teacherId,
  };
  const topic = await StudentTopic.findOneAndUpdate(
    { organizationId: lecture.organizationId, studentId, topicKey: key },
    { $setOnInsert: { ...base, status: "pending", history: [note(user, present ? "taught" : "missed", `${lecture.title} on ${lecture.date}`)] } },
    { upsert: true, new: true },
  );
  const byThisLecture = String(topic.completedLectureId || "") === String(lecture._id) && topic.completedVia === "lecture";
  if (present && topic.status === "pending") {
    Object.assign(topic, { status: "completed", completedDate: lecture.date, completedVia: "lecture", completedLectureId: lecture._id });
    topic.history.push(note(user, "completed", `Attended ${lecture.title} on ${lecture.date}`));
    await topic.save();
  } else if (!present && byThisLecture) {
    // A correction: the student was marked present by mistake. Only this lecture's credit is withdrawn.
    Object.assign(topic, { status: "pending", completedDate: "", completedVia: "", completedLectureId: null });
    topic.history.push(note(user, "reopened", `Marked absent for ${lecture.title} on ${lecture.date}`));
    await topic.save();
  }
}

// The students a lecture is for: those in the batch when it was made. Lectures made before that
// snapshot existed fall back to the batch's students today.
async function lectureStudentIds(lecture) {
  if (Array.isArray(lecture.eligibleStudents)) return lecture.eligibleStudents;
  const batch = await Batch.findOne({ _id: lecture.batchId, organizationId: lecture.organizationId }).select("students").lean();
  return batch?.students || [];
}

// Each student's check-in on the lecture's day, from daily attendance. Read only: never changed here.
const CHECKED_IN = ["present", "late", "half_day"];
async function checkInsFor(lecture, studentIds) {
  const rows = await Attendance.find({ organizationId: lecture.organizationId, userId: { $in: studentIds }, date: lecture.date })
    .select("userId status checkInTime").lean();
  return new Map(rows.filter((r) => CHECKED_IN.includes(r.status) || r.checkInTime).map((r) => [String(r.userId), { status: r.status, checkInTime: r.checkInTime || "" }]));
}

// records: [{ studentId, status: "present" | "absent" | "rejected" }]. Every student must be one the
// lecture is for. "rejected" denies a check-in, so only a student who checked in can have it; it counts
// as not attended. A student with no record yet is undecided and their progress waits.
// ponytail: one write per student, no transaction; each step is idempotent, so a retry finishes the job.
async function markAttendance(lecture, records, user) {
  if (lecture.status === "cancelled") throw httpError(400, "This lecture was cancelled");
  if (lecture.status === "in_progress") throw httpError(400, "This lecture is still running. Stop it in Time Tracking first.");
  if (lecture.date > await getOrgToday(lecture.organizationId)) throw httpError(400, "Attendance can be marked on or after the lecture date");
  if (!Array.isArray(records) || !records.length) throw httpError(400, "Mark at least one student");
  const batch = await Batch.findOne({ _id: lecture.batchId, organizationId: lecture.organizationId }).select("courseId").lean();
  const ids = await lectureStudentIds(lecture);
  const enrolled = new Set(ids.map(String));
  const checkIns = await checkInsFor(lecture, ids);
  const topics = await lectureTopics(lecture);
  const seen = new Set();
  for (const r of records) {
    if (!enrolled.has(String(r?.studentId))) throw httpError(400, "Every student must be one this lecture was for");
    if (!["present", "absent", "rejected"].includes(r.status)) throw httpError(400, "Status must be present, absent or rejected");
    if (r.status === "rejected" && !checkIns.has(String(r.studentId))) throw httpError(400, "Only a student who checked in can be denied");
    if (seen.has(String(r.studentId))) throw httpError(400, "A student is listed twice");
    seen.add(String(r.studentId));
  }
  for (const r of records) {
    const method = checkIns.has(String(r.studentId)) ? "checkin" : "manual";
    const existing = await LectureAttendance.findOne({ lectureId: lecture._id, studentId: r.studentId, kind: "regular" });
    if (!existing) {
      try {
        await LectureAttendance.create({
          organizationId: lecture.organizationId, lectureId: lecture._id, batchId: lecture.batchId, studentId: r.studentId,
          kind: "regular", status: r.status, method, date: lecture.date, markedBy: user._id, markedAt: new Date(),
        });
      } catch (err) {
        // Two people saved at once: the other request's record stands; this one becomes a change to it below.
        if (err.code !== 11000) throw err;
        const raced = await LectureAttendance.findOne({ lectureId: lecture._id, studentId: r.studentId, kind: "regular" });
        if (raced.status !== r.status) {
          raced.changes.push({ from: raced.status, to: r.status, byUserId: user._id, byName: nameOf(user) });
          Object.assign(raced, { status: r.status, method, markedBy: user._id, markedAt: new Date() });
          await raced.save();
        }
      }
    } else if (existing.status !== r.status) {
      existing.changes.push({ from: existing.status, to: r.status, byUserId: user._id, byName: nameOf(user) });
      Object.assign(existing, { status: r.status, method, markedBy: user._id, markedAt: new Date() });
      await existing.save();
    }
    for (const topic of topics) await syncTopic(lecture, batch, r.studentId, r.status === "present", user, topic);
  }
  if (lecture.status === "scheduled") await Lecture.updateOne({ _id: lecture._id }, { $set: { status: "completed" } });
}

const MISSED = ["absent", "rejected"];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// A student who missed the lecture is taught its topic later (a recovery session). The original lecture
// and the absence stay as they are; the topic is completed on the date the student was actually taught.
async function recordMakeup(lecture, studentId, { date, notes, startTime, durationMinutes, topicTaught }, user) {
  if (!isValidDateString(date)) throw httpError(400, "Choose the date the student attended");
  if (date < lecture.date) throw httpError(400, "A make-up can't be before the original lecture");
  if (date > await getOrgToday(lecture.organizationId)) throw httpError(400, "A make-up can't be in the future");
  if (startTime && !TIME.test(String(startTime))) throw httpError(400, "Start time must be HH:MM");
  const minutes = durationMinutes === undefined || durationMinutes === "" ? 0 : Number(durationMinutes);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 600) throw httpError(400, "Duration must be between 0 and 600 minutes");
  const absence = await LectureAttendance.findOne({ lectureId: lecture._id, studentId: String(studentId), kind: "regular", status: { $in: MISSED } });
  if (!absence) throw httpError(400, "Only a student marked absent for this lecture can attend a make-up");
  const topics = await StudentTopic.find({ organizationId: lecture.organizationId, studentId: absence.studentId, topicKey: { $in: keysOf(lecture) } });
  const pending = topics.filter((t) => t.status === "pending");
  if (topics.length && !pending.length) throw httpError(409, `This lecture's topics were already completed on ${topics[0].completedDate}`);
  let makeup;
  try {
    makeup = await LectureAttendance.create({
      organizationId: lecture.organizationId, lectureId: lecture._id, batchId: lecture.batchId, studentId: absence.studentId,
      kind: "makeup", status: "present", method: "manual", date, notes: String(notes || "").slice(0, 1000), markedBy: user._id, markedAt: new Date(),
      startTime: startTime ? String(startTime) : "", durationMinutes: minutes, topicTaught: String(topicTaught || "").trim().slice(0, 300),
    });
  } catch (err) {
    if (err.code === 11000) throw httpError(409, "A make-up is already recorded for this student and lecture");
    throw err;
  }
  for (const topic of pending) {
    Object.assign(topic, { status: "completed", completedDate: date, completedVia: "makeup", completedLectureId: lecture._id });
    topic.history.push(note(user, "completed", `Make-up on ${date} for the lecture of ${lecture.date}`));
    await topic.save();
  }
  return makeup;
}

// The lecture's topics changed after attendance was marked. Students marked for it get the topics added;
// the topics taken off lose this lecture's credit: a record this lecture made is removed unless something
// else (a make-up, another lecture) completed it, and one only this lecture completed goes back to pending.
async function resyncLectureTopics(lecture, previousIds, user) {
  const marks = await LectureAttendance.find({ lectureId: lecture._id, kind: "regular" }).select("studentId status").lean();
  if (!marks.length) return;
  const { organizationId } = lecture;
  const topics = await lectureTopics(lecture);
  const now = new Set(topics.map((t) => t.key));
  const removed = keysOf(lecture, previousIds).filter((k) => !now.has(k));
  if (removed.length) {
    await StudentTopic.deleteMany({ organizationId, topicKey: { $in: removed }, originalLectureId: lecture._id, $or: [{ status: "pending" }, { completedLectureId: lecture._id, completedVia: "lecture" }] });
    await StudentTopic.updateMany(
      { organizationId, topicKey: { $in: removed }, completedLectureId: lecture._id, completedVia: "lecture" },
      { $set: { status: "pending", completedDate: "", completedVia: "", completedLectureId: null }, $push: { history: note(user, "reopened", `Taken off ${lecture.title} on ${lecture.date}`) } },
    );
  }
  const batch = await Batch.findOne({ _id: lecture.batchId, organizationId }).select("courseId").lean();
  for (const m of marks) {
    for (const topic of topics) await syncTopic(lecture, batch, m.studentId, m.status === "present", user, topic);
  }
}

// ---- Reading progress ----

const inRange = (from, to) => (from || to ? { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } : null);

// Everything about one student's progress, optionally limited to lectures between two dates.
async function studentProgress(organizationId, studentId, { from, to } = {}) {
  const range = inRange(from, to);
  const batches = await Batch.find({ organizationId, students: studentId }).populate("courseId", "title").populate("teacherId", "firstName lastName").select("batchName courseId teacherId startDate endDate status").lean();
  const topicFilter = { organizationId, studentId, ...(range ? { originalDate: range } : {}) };
  const [topics, attendance] = await Promise.all([
    StudentTopic.find(topicFilter).populate("lecturerId", "firstName lastName").populate("topicId", "day").sort({ originalDate: 1 }).lean(),
    LectureAttendance.find({ organizationId, studentId, ...(range ? { date: range } : {}) })
      .populate({ path: "lectureId", select: "title subject portion date startTime endTime actualStartTime actualEndTime durationMinutes teacherId", populate: { path: "teacherId", select: "firstName lastName" } })
      .populate("markedBy", "firstName lastName")
      .sort({ date: 1 }).lean(),
  ]);
  // A pending topic the student missed (absent, or check-in denied) needs a recovery session.
  const missed = new Set(attendance.filter((a) => a.kind === "regular" && MISSED.includes(a.status)).map((a) => String(a.lectureId?._id || a.lectureId)));
  for (const t of topics) {
    t.recoveryRequired = t.status === "pending" && missed.has(String(t.originalLectureId));
    t.day = t.topicId?.day ?? null; // the syllabus day it belongs to
    t.topicId = t.topicId?._id ?? null;
  }
  const lecturesAssigned = await assignedLectureCounts(organizationId, studentId, batches.map((b) => b._id), range);
  const courseIds = [...new Set(batches.map((b) => String(b.courseId?._id || b.courseId)).filter(Boolean))];
  const syllabus = await CourseTopic.aggregate([
    { $match: { organizationId, courseId: { $in: courseIds.map((id) => new mongoose.Types.ObjectId(id)) }, isActive: true } },
    { $group: { _id: "$courseId", n: { $sum: 1 }, days: { $addToSet: "$day" } } },
  ]);
  const syllabusSize = Object.fromEntries(syllabus.map((s) => [String(s._id), s.n]));
  const syllabusDays = Object.fromEntries(syllabus.map((s) => [String(s._id), s.days.filter((d) => d !== null).length]));

  const courses = batches.map((b) => {
    const mine = topics.filter((t) => String(t.batchId) === String(b._id));
    const completed = mine.filter((t) => t.status === "completed").length;
    const pending = mine.filter((t) => t.status === "pending").length;
    const regular = attendance.filter((a) => String(a.batchId) === String(b._id) && a.kind === "regular");
    // The total portion is the syllabus when one exists, otherwise the topics taught so far.
    const total = Math.max(syllabusSize[String(b.courseId?._id)] || 0, mine.length);
    return {
      batchId: b._id, batchName: b.batchName, course: b.courseId?.title || "", status: b.status,
      teacher: [b.teacherId?.firstName, b.teacherId?.lastName].filter(Boolean).join(" "),
      syllabusTopics: syllabusSize[String(b.courseId?._id)] || 0, syllabusDays: syllabusDays[String(b.courseId?._id)] || 0,
      totalPortion: total, completed, pending, notYetTaught: Math.max(0, total - mine.length),
      recoveryRequired: mine.filter((t) => t.recoveryRequired).length,
      progress: total ? Math.round((completed / total) * 100) : 0,
      // Original attendance only; make-ups (recovery sessions) are counted on their own.
      lecturesAssigned: lecturesAssigned[String(b._id)] || 0,
      lecturesAttended: regular.filter((a) => a.status === "present").length,
      lecturesMissed: regular.filter((a) => MISSED.includes(a.status)).length,
      makeups: attendance.filter((a) => String(a.batchId) === String(b._id) && a.kind === "makeup").length,
    };
  });
  return { courses, topics, attendance };
}

// Lectures held for each batch that this student was expected at: those whose snapshot names them,
// and older lectures with no snapshot. Cancelled, running and future lectures don't count.
async function assignedLectureCounts(organizationId, studentId, batchIds, range) {
  const today = await getOrgToday(organizationId);
  const rows = await Lecture.aggregate([
    { $match: {
      organizationId, batchId: { $in: batchIds }, isActive: true, status: { $in: ["scheduled", "completed"] },
      date: { ...(range || {}), $lte: range?.$lte && range.$lte < today ? range.$lte : today },
      $or: [{ eligibleStudents: new mongoose.Types.ObjectId(String(studentId)) }, { eligibleStudents: { $exists: false } }],
    } },
    { $group: { _id: "$batchId", n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
}

// Topics the given students missed and haven't recovered yet, oldest first, for the recovery list.
// The pending topics of lectures a student missed (absent, or check-in denied): they need a make-up.
async function recoveryQuery(organizationId, studentIds, batchId) {
  const missedRecords = await LectureAttendance.find({ organizationId, kind: "regular", status: { $in: MISSED }, ...(studentIds ? { studentId: { $in: studentIds } } : {}), ...(batchId ? { batchId } : {}) })
    .select("lectureId studentId status").lean();
  if (!missedRecords.length) return null;
  const filter = { organizationId, status: "pending", $or: missedRecords.map((a) => ({ studentId: a.studentId, originalLectureId: a.lectureId })) };
  return { missedRecords, filter };
}

async function pendingRecoveries(organizationId, studentIds, { batchId } = {}) {
  const found = await recoveryQuery(organizationId, studentIds, batchId);
  if (!found) return [];
  const status = new Map(found.missedRecords.map((a) => [`${a.studentId}:${a.lectureId}`, a.status]));
  const topics = await StudentTopic.find(found.filter)
    .populate("studentId", "firstName lastName username userId photoUrl")
    .populate("lecturerId", "firstName lastName")
    .populate({ path: "originalLectureId", select: "title subject portion date startTime batchId", populate: { path: "batchId", select: "batchName" } })
    .sort({ originalDate: 1 }).limit(1000).lean();
  return topics.map((t) => ({ ...t, attendanceStatus: status.get(`${t.studentId?._id}:${t.originalLectureId?._id}`) || "absent" }));
}

// How many topics await a make-up, without loading them (dashboard counts).
// batchIds: only make-ups owed in those batches (a teacher's own).
async function pendingRecoveryCount(organizationId, batchIds) {
  const found = await recoveryQuery(organizationId, undefined, batchIds ? { $in: batchIds } : undefined);
  return found ? StudentTopic.countDocuments(found.filter) : 0;
}

module.exports = { teacherStudentIds,
  coveredIds, lectureTopics, resyncLectureTopics, visibleStudentIds, loadStudent, markAttendance, recordMakeup, studentProgress, pendingRecoveries, pendingRecoveryCount,
  lectureStudentIds, checkInsFor, note, nameOf,
};
