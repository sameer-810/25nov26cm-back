const { currentConnection } = require("../tenancy");
const { time12 } = require("../dates");
const Lecture = require("../../models/Lecture");
const TimeBreak = require("../../models/TimeBreak");
const Batch = require("../../models/Batch");
const CourseTopic = require("../../models/CourseTopic");
const Organization = require("../../models/Organization");
const AcademyCounter = require("../../models/AcademyCounter");
const { isObjectId, httpError } = require("../identity");
const { can } = require("../permissions");
const { optionalText, requiredText } = require("./access");

// Shared by the Lectures page and the Time Tracking lecture timer, so a lecture is made one way.

// What was taught. topicIds lists the syllabus topics (topicId, from older screens, names one); each must
// belong to the batch's course. A topic the lecture already had keeps who ticked it and when, and stays
// even if it has since been removed from the syllabus. previous: the lecture's coveredTopics so far.
async function teaching(body, batchId, organizationId, { user = null, previous = [] } = {}) {
  const out = {};
  if (body.subject !== undefined) out.subject = optionalText(body.subject, "Subject", 200);
  if (body.portion !== undefined) out.portion = optionalText(body.portion, "Portion taught", 1000);
  if (body.description !== undefined) out.description = optionalText(body.description, "Description", 2000);
  const ids = body.topicIds !== undefined ? body.topicIds
    : body.topicId !== undefined ? (body.topicId ? [body.topicId] : []) : undefined;
  if (ids !== undefined) {
    if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => !isObjectId(String(id)))) throw httpError(400, "Choose topics from this batch's course");
    const unique = [...new Set(ids.map(String))];
    const kept = new Map(previous.map((c) => [String(c.topicId), { topicId: c.topicId, markedBy: c.markedBy, markedAt: c.markedAt }]));
    const added = unique.filter((id) => !kept.has(id));
    if (added.length) {
      const batch = await Batch.findOne({ _id: batchId, organizationId }).select("courseId").lean();
      const found = await CourseTopic.countDocuments({ _id: { $in: added }, organizationId, courseId: batch?.courseId, isActive: true });
      if (found !== added.length) throw httpError(400, "Choose topics from this batch's course");
    }
    out.coveredTopics = unique.map((id) => kept.get(id) || { topicId: id, markedBy: user?._id, markedAt: new Date() });
    out.topicId = unique[0] || null;
  }
  if (body.customTopics !== undefined) {
    if (!Array.isArray(body.customTopics) || body.customTopics.length > 50) throw httpError(400, "Add at most 50 custom topics");
    out.customTopics = [...new Set(body.customTopics.map((t) => optionalText(t, "Custom topic", 300)).filter(Boolean))];
  }
  return out;
}

async function assertNoClash(lecture, session) {
  const { _id, organizationId, teacherId, batchId, date, startTime, endTime } = lecture;
  const clash = await Lecture.findOne({
    organizationId, date, _id: { $ne: _id }, isActive: true, status: { $ne: "cancelled" },
    startTime: { $lt: endTime }, endTime: { $gt: startTime },
    $or: [{ teacherId }, { batchId }],
  }).session(session).lean();
  if (!clash) return;
  const who = String(clash.teacherId) === String(teacherId) ? "This teacher" : "This batch";
  throw httpError(409, `${who} already has a lecture from ${time12(clash.startTime)} to ${time12(clash.endTime)} on ${date}`);
}

// The same syllabus topic taught to the same batch twice on one day is usually a double entry.
// lecture.$locals.allowRepeatTopic (the "Teach again" tick) saves it anyway.
async function assertTopicNotRepeated(lecture, session) {
  const ids = (lecture.coveredTopics || []).map((c) => c.topicId);
  if (!ids.length || lecture.$locals.allowRepeatTopic) return;
  const { _id, organizationId, batchId, date } = lecture;
  const repeat = await Lecture.findOne({
    organizationId, batchId, date, _id: { $ne: _id }, isActive: true, status: { $ne: "cancelled" }, "coveredTopics.topicId": { $in: ids },
  }).select("title startTime").session(session).lean();
  if (repeat) throw httpError(409, `This batch was already taught one of these topics on ${date} in "${repeat.title}" at ${time12(repeat.startTime)}. Tick Teach again to save it anyway.`);
}

// Two simultaneous requests could each see a free slot. Writing the teacher's and
// the batch's row for that day makes them queue, so the second sees the first.
async function saveWithoutClash(lecture) {
  const { organizationId } = lecture;
  const keys = [`lecture:${lecture.teacherId}:${lecture.date}`, `lecture:${lecture.batchId}:${lecture.date}`];
  await Promise.all(keys.map((key) => AcademyCounter.updateOne({ organizationId, key }, { $setOnInsert: { seq: 0 } }, { upsert: true }).catch((err) => {
    if (err.code !== 11000) throw err;
  })));
  const session = await currentConnection().startSession();
  try {
    await session.withTransaction(async () => {
      await AcademyCounter.updateMany({ organizationId, key: { $in: keys } }, { $inc: { seq: 1 } }, { session });
      if (lecture.status !== "cancelled") { await assertNoClash(lecture, session); await assertTopicNotRepeated(lecture, session); }
      await lecture.save({ session });
    });
  } finally {
    await session.endSession();
  }
}

// ---- Lectures started from the Time Tracking timer ----

const LECTURE_ROLES = ["org_admin", "manager", "teacher"];
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toTime = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
// A lecture lies within one day: it ends at least a minute after it starts and at 23:59 at the latest.
const endAfter = (startTime, endTime, overnight) => toTime(Math.min(1439, Math.max(toMinutes(startTime) + 1, overnight ? 1439 : toMinutes(endTime))));

// Whether this person may record academy lectures: an academy with Lectures on, and the Lectures switch.
async function canRecordLectures(user) {
  if (!LECTURE_ROLES.includes(user.role) || !user.organizationId) return false;
  const org = await Organization.findById(user.organizationId).select("type features isActive").lean();
  return Boolean(org?.isActive && org.type === "academy" && org.features?.lectures !== false && (user.role === "org_admin" || can(user, "lectures")));
}

// The batches a person may start a lecture for: a teacher their own, admins and managers any.
const batchScope = (user) => ({ organizationId: user.organizationId, isActive: true, ...(user.role === "teacher" ? { teacherId: user._id } : {}) });

// Creates the Lecture for a timer that has just started (timeBreak). The students in the batch
// right now are the ones expected; anyone who joins later is never counted absent for it.
async function createTimerLecture(user, body, timeBreak) {
  if (!(await canRecordLectures(user))) throw httpError(403, "Ask your admin for access to Lectures");
  if (!isObjectId(String(body.batchId ?? ""))) throw httpError(400, "Choose a batch");
  const batch = await Batch.findOne({ ...batchScope(user), _id: String(body.batchId) }).select("students").lean();
  if (!batch) throw httpError(400, "Choose one of your active batches");
  const lecture = new Lecture({
    organizationId: user.organizationId,
    batchId: batch._id,
    teacherId: user._id,
    title: requiredText(body.title, "Lecture title", 200),
    date: timeBreak.date,
    startTime: timeBreak.startTime,
    endTime: endAfter(timeBreak.startTime, timeBreak.startTime, false),
    status: "in_progress",
    source: "timer",
    ...(await teaching(body, batch._id, user.organizationId, { user })),
    eligibleStudents: batch.students,
    timeBreakId: timeBreak._id,
    startedAt: timeBreak.startedAt,
    createdBy: user._id,
  });
  await saveWithoutClash(lecture);
  return lecture;
}

// Marks a scheduled lecture as being taught now, by this timer.
async function startScheduledLecture(lecture, timeBreak) {
  const started = await Lecture.findOneAndUpdate(
    { _id: lecture._id, status: "scheduled", timeBreakId: null },
    { $set: { status: "in_progress", timeBreakId: timeBreak._id, startedAt: timeBreak.startedAt } },
    { new: true },
  );
  if (!started) throw httpError(409, "This lecture was already started or isn't scheduled any more");
  return started;
}

// The timer stopped: the lecture gets its real end, duration and Completed. A timer-made lecture
// takes the timer's times; a scheduled one keeps its timetable and records the actual times beside it.
async function finishTimerLecture(timeBreak) {
  const lecture = await Lecture.findOne({ _id: timeBreak.lectureId, timeBreakId: timeBreak._id });
  if (!lecture || lecture.status !== "in_progress") return null;
  const actualEndTime = endAfter(timeBreak.startTime, timeBreak.endTime, timeBreak.overnight);
  const update = { status: "completed", endedAt: timeBreak.endedAt, durationMinutes: timeBreak.duration, actualStartTime: timeBreak.startTime, actualEndTime };
  if (lecture.source === "timer") update.endTime = actualEndTime;
  return Lecture.findOneAndUpdate({ _id: lecture._id, status: "in_progress" }, { $set: update }, { new: true });
}

// A lecture still "in progress" whose timer has stopped (the stop reached the timer but not the
// lecture, after a network or server failure) is completed from the saved timer.
async function settleTimerLecture(lecture) {
  if (lecture.status !== "in_progress" || !lecture.timeBreakId) return lecture;
  const timeBreak = await TimeBreak.findOne({ _id: lecture.timeBreakId, status: "completed" }).lean();
  if (!timeBreak) return lecture;
  return (await finishTimerLecture(timeBreak)) || (await Lecture.findById(lecture._id));
}

module.exports = {
  teaching, saveWithoutClash, canRecordLectures, batchScope, createTimerLecture, startScheduledLecture, finishTimerLecture, settleTimerLecture,
};
