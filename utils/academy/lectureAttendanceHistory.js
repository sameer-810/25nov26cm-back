// One student's lecture-wise attendance, reconciled with their daily attendance. Read only: daily
// attendance (Attendance) and lecture attendance (LectureAttendance) stay separate records; this only
// lines them up by student and date (YYYY-MM-DD on the organization's clock, as both are stored).
const mongoose = require("mongoose");
const Attendance = require("../../models/Attendance");
const Batch = require("../../models/Batch");
const CourseTopic = require("../../models/CourseTopic");
const Lecture = require("../../models/Lecture");
const LectureAttendance = require("../../models/LectureAttendance");
const { getOrgToday } = require("../orgTime");
const { coveredIds, nameOf } = require("./progress");

const DAILY_PRESENT = ["present", "late", "half_day"];
// When a student has more than one daily record on a date (several attendance policies), the best one stands.
const DAILY_RANK = { present: 5, late: 4, half_day: 3, pending: 2, absent: 1 };
// The statuses a history row can have, for the filter.
const ROW_STATUSES = ["attended", "absent", "rejected", "pending", "review"];

// The row's status from the lecture record and that day's daily attendance:
//   no lecture record yet → pending (the teacher hasn't decided)
//   lecture absent / rejected → absent / rejected, whatever the daily record says
//   lecture present + daily absent → review (not counted as attended)
//   lecture present + daily pending (check-in awaiting approval) → pending
//   lecture present + daily present/late/half day, or no daily record → attended
function rowStatus(record, daily) {
  if (!record) return "pending";
  if (record.status !== "present") return record.status;
  if (daily === "absent") return "review";
  if (daily === "pending") return "pending";
  return "attended";
}

const bestDaily = (rows) => {
  const byDate = new Map();
  for (const r of rows) {
    const current = byDate.get(r.date);
    if (!current || (DAILY_RANK[r.status] || 0) > (DAILY_RANK[current] || 0)) byDate.set(r.date, r.status);
  }
  return byDate;
};

const oid = (id) => new mongoose.Types.ObjectId(String(id));

// filters: { from, to, batchId, courseId, status, page, limit }. Dates are already validated.
async function lectureAttendanceHistory(organizationId, studentId, filters = {}) {
  const { from, to, batchId, courseId, status } = filters;
  const page = Math.max(1, Number.parseInt(filters.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(filters.limit, 10) || 25));
  const today = await getOrgToday(organizationId);
  const until = to && to < today ? to : today; // future lectures aren't held yet
  const dateRange = { ...(from ? { $gte: from } : {}), $lte: until };

  // The student's batches now, plus any batch they have lecture records in (they may have left it since).
  const [memberOf, recordBatchIds] = await Promise.all([
    Batch.find({ organizationId, students: studentId }).distinct("_id"),
    LectureAttendance.find({ organizationId, studentId, kind: "regular" }).distinct("batchId"),
  ]);
  const allBatches = await Batch.find({ organizationId, _id: { $in: [...memberOf, ...recordBatchIds] } }).populate("courseId", "title").select("batchName courseId").lean();
  const batches = allBatches.filter((b) => (!batchId || String(b._id) === String(batchId)) && (!courseId || String(b.courseId?._id || b.courseId) === String(courseId)));
  const batchById = new Map(batches.map((b) => [String(b._id), b]));
  const batchIds = batches.map((b) => b._id);

  // Lectures held for those batches that the student was expected at (in the batch when it was made, or an
  // older lecture with no snapshot), plus any lecture the student has a record for. Cancelled ones don't count.
  const records = await LectureAttendance.find({ organizationId, studentId, kind: "regular", batchId: { $in: batchIds }, date: dateRange })
    .populate("markedBy", "firstName lastName username").lean();
  const lectures = await Lecture.find({
    organizationId, batchId: { $in: batchIds }, isActive: true, date: dateRange,
    $or: [
      { status: { $in: ["scheduled", "completed"] }, $or: [{ eligibleStudents: oid(studentId) }, { eligibleStudents: { $exists: false } }] },
      { _id: { $in: records.map((r) => r.lectureId) } },
    ],
  }).populate("teacherId", "firstName lastName username").select("title subject topicId coveredTopics customTopics date startTime endTime actualStartTime actualEndTime durationMinutes status batchId teacherId").sort({ date: -1, startTime: -1 }).lean();

  const topicIds = [...new Set(lectures.flatMap((l) => coveredIds(l).map(String)))];
  const [topics, dailyRows] = await Promise.all([
    topicIds.length ? CourseTopic.find({ _id: { $in: topicIds } }).select("title").lean() : [],
    Attendance.find({ organizationId, userId: studentId, ...(from || to ? { date: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {}) }).select("date status").lean(),
  ]);
  const topicTitle = new Map(topics.map((t) => [String(t._id), t.title]));
  const recordOf = new Map(records.map((r) => [String(r.lectureId), r]));
  const daily = bestDaily(dailyRows);

  const rows = lectures.map((l) => {
    const record = recordOf.get(String(l._id)) || null;
    const batch = batchById.get(String(l.batchId));
    const last = record?.changes?.length ? record.changes[record.changes.length - 1] : null;
    return {
      lectureId: l._id,
      date: l.date,
      startTime: l.actualStartTime || l.startTime,
      endTime: l.actualEndTime || l.endTime,
      durationMinutes: l.durationMinutes || 0,
      lecture: l.title,
      lectureStatus: l.status,
      course: batch?.courseId?.title || "",
      courseId: batch?.courseId?._id || null,
      batch: batch?.batchName || "",
      batchId: l.batchId,
      // Syllabus topics by id; a lecture with none (or a topic since deleted) shows what was recorded on it.
      topics: [...coveredIds(l).map((id) => ({ topicId: id, title: topicTitle.get(String(id)) || "" })).filter((t) => t.title), ...(l.customTopics || []).map((title) => ({ topicId: null, title }))],
      teacher: l.teacherId ? nameOf(l.teacherId) : "",
      dailyStatus: daily.get(l.date) || null,
      lectureAttendance: record ? record.status : null,
      method: record?.method || "",
      markedBy: record?.markedBy ? nameOf(record.markedBy) : "",
      markedAt: record?.markedAt || null,
      lastChange: last ? { from: last.from, to: last.to, by: last.byName, at: last.at } : null,
      status: rowStatus(record, daily.get(l.date)),
    };
  });

  const count = (s) => rows.filter((r) => r.status === s).length;
  const summary = {
    daysPresent: [...daily.values()].filter((s) => DAILY_PRESENT.includes(s)).length,
    daysAbsent: [...daily.values()].filter((s) => s === "absent").length,
    daysPending: [...daily.values()].filter((s) => s === "pending").length,
    lecturesConducted: rows.length,
    lecturesAttended: count("attended"),
    lecturesMissed: count("absent") + count("rejected"),
    pending: count("pending"),
    review: count("review"),
  };
  const shown = status ? rows.filter((r) => r.status === status) : rows;
  return {
    summary,
    rows: shown.slice((page - 1) * limit, page * limit),
    total: shown.length,
    page,
    pages: Math.max(1, Math.ceil(shown.length / limit)),
    filters: { batches: allBatches.map((b) => ({ _id: b._id, name: b.batchName, courseId: b.courseId?._id || null, course: b.courseId?.title || "" })) },
  };
}

module.exports = { lectureAttendanceHistory, rowStatus, ROW_STATUSES };
