// The lectures part of the staff dashboard: today's, the coming week's, and recent lectures whose
// attendance isn't fully marked yet. Scoped like the Lectures page (utils/academy/studentRecords.js).
const Lecture = require("../../models/Lecture");
const LectureAttendance = require("../../models/LectureAttendance");
const Batch = require("../../models/Batch");
const { addDays } = require("../dates");
const { lectureScope } = require("./studentRecords");

const VIEW = "title date startTime endTime room status batchId teacherId eligibleStudents";
const UPCOMING_DAYS = 7;
const LOOKBACK_DAYS = 14;
const LISTED = 10;

const row = (l, marked, expected) => ({
  _id: l._id, title: l.title, date: l.date, startTime: l.startTime, endTime: l.endTime, room: l.room, status: l.status,
  batch: l.batchId?.batchName || "", teacher: l.teacherId ? `${l.teacherId.firstName || ""} ${l.teacherId.lastName || ""}`.trim() : "",
  ...(expected !== undefined ? { marked, expected } : {}),
});

async function teachingSummary(user, today) {
  const base = { ...lectureScope(user), status: { $ne: "cancelled" } };
  const find = (date) => Lecture.find({ ...base, date }).select(VIEW)
    .populate("batchId", "batchName").populate("teacherId", "firstName lastName").sort({ date: 1, startTime: 1 });

  const [todays, upcoming, recent] = await Promise.all([
    find(today).limit(50).lean(),
    find({ $gt: today, $lte: addDays(today, UPCOMING_DAYS) }).limit(LISTED).lean(),
    // ponytail: a fortnight of lectures, at most 200; widen when attendance is marked later than that.
    find({ $gte: addDays(today, -LOOKBACK_DAYS), $lt: today }).limit(200).lean(),
  ]);

  // How many of each past lecture's students have a decision; a lecture is waiting until all do.
  const ids = recent.map((l) => l._id);
  const [marks, batches] = await Promise.all([
    LectureAttendance.aggregate([
      { $match: { lectureId: { $in: ids }, kind: "regular" } },
      { $group: { _id: "$lectureId", n: { $sum: 1 } } },
    ]),
    Batch.find({ _id: { $in: recent.filter((l) => !l.eligibleStudents).map((l) => l.batchId?._id) } }).select("students").lean(),
  ]);
  const markedOf = new Map(marks.map((m) => [String(m._id), m.n]));
  const batchSize = new Map(batches.map((b) => [String(b._id), (b.students || []).length]));
  const waiting = recent
    .map((l) => {
      const expected = l.eligibleStudents ? l.eligibleStudents.length : batchSize.get(String(l.batchId?._id)) || 0;
      return row(l, markedOf.get(String(l._id)) || 0, expected);
    })
    .filter((l) => l.expected > 0 && l.marked < l.expected)
    .reverse();

  return {
    today,
    lecturesToday: todays.map((l) => row(l)),
    upcoming: upcoming.map((l) => row(l)),
    awaitingAttendance: waiting.slice(0, LISTED),
    awaitingAttendanceCount: waiting.length,
  };
}

module.exports = { teachingSummary };
