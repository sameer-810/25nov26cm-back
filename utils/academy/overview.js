// The academy section of the admin dashboard: batches, syllabus completion, make-ups owed and
// this week's lectures, from the same records Student Progress reads (utils/academy/progress.js).
const Batch = require("../../models/Batch");
const CourseTopic = require("../../models/CourseTopic");
const StudentTopic = require("../../models/StudentTopic");
const Lecture = require("../../models/Lecture");
const { periodRange } = require("../attendanceStats");
const { pendingRecoveryCount } = require("./progress");

const LISTED = ["active", "upcoming"];
const MAX_BATCHES = 200;

const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const personName = (p) => (p ? `${p.firstName || ""} ${p.lastName || ""}`.trim() : "");

// teacherId narrows everything to that teacher's own batches and lectures (the teacher dashboard).
async function academyOverview(organizationId, today, { teacherId } = {}) {
  const mine = teacherId ? { teacherId } : {};
  const batches = await Batch.find({ organizationId, isActive: true, status: { $in: LISTED }, ...mine })
    .populate("courseId", "title").populate("teacherId", "firstName lastName")
    .select("batchName courseId teacherId students status startDate endDate")
    .sort({ startDate: 1 }).limit(MAX_BATCHES).lean();
  const batchIds = batches.map((b) => b._id);
  const courseIds = [...new Map(batches.filter((b) => b.courseId).map((b) => [String(b.courseId._id), b.courseId._id])).values()];
  const week = periodRange("weekly", today);

  const [syllabus, taught, lecturesThisWeek, pendingRecovery] = await Promise.all([
    CourseTopic.aggregate([
      { $match: { organizationId, courseId: { $in: courseIds }, isActive: true } },
      { $group: { _id: "$courseId", n: { $sum: 1 } } },
    ]),
    StudentTopic.aggregate([
      { $match: { organizationId, batchId: { $in: batchIds } } },
      { $group: { _id: "$batchId", topics: { $addToSet: "$topicKey" }, completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } } } },
      { $project: { taught: { $size: "$topics" }, completed: 1 } },
    ]),
    Lecture.countDocuments({ organizationId, isActive: true, ...mine, status: { $ne: "cancelled" }, date: { $gte: week.start, $lte: week.end } }),
    pendingRecoveryCount(organizationId, teacherId ? batchIds : undefined),
  ]);
  const syllabusSize = new Map(syllabus.map((s) => [String(s._id), s.n]));
  const byBatch = new Map(taught.map((t) => [String(t._id), t]));

  // A batch's completion: topics completed by its students out of every student × the course's
  // portion (the syllabus, or the topics taught so far when the course has none), as on Student Progress.
  const rows = batches.map((b) => {
    const stats = byBatch.get(String(b._id));
    const students = (b.students || []).length;
    const portion = Math.max(syllabusSize.get(String(b.courseId?._id)) || 0, stats?.taught || 0);
    const completed = stats?.completed || 0;
    return {
      _id: b._id, batchName: b.batchName, status: b.status, course: b.courseId?.title || "", teacher: personName(b.teacherId),
      students, portion, progress: percent(completed, students * portion),
    };
  });
  const active = rows.filter((r) => r.status === "active");
  const measured = active.filter((r) => r.students > 0 && r.portion > 0);
  const enrolled = new Set(batches.filter((b) => b.status === "active").flatMap((b) => (b.students || []).map(String)));

  return {
    activeBatches: active.length,
    upcomingBatches: rows.length - active.length,
    studentsEnrolled: enrolled.size,
    averageProgress: measured.length ? Math.round(measured.reduce((sum, r) => sum + r.progress, 0) / measured.length) : 0,
    pendingRecovery,
    lecturesThisWeek,
    batches: [...active, ...rows.filter((r) => r.status !== "active")],
  };
}

module.exports = { academyOverview };
