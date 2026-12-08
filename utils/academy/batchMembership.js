// Batch.students is the one record of who is in a batch; the batch page and the student's profile both
// read it. Every change to it goes through here, to keep the history and the upcoming lectures in step.
const Lecture = require("../../models/Lecture");
const LectureAttendance = require("../../models/LectureAttendance");
const StudentAssignment = require("../../models/StudentAssignment");
const { getOrgToday } = require("../orgTime");

const name = (u) => (u ? `${u.firstName} ${u.lastName === "-" ? "" : u.lastName}`.trim() : "");

// A lecture keeps its own list of students. Lectures still to be taught follow the batch; past lectures,
// and any with attendance already marked, keep the list they had.
async function syncUpcomingLectures(batch, added, removed) {
  const today = await getOrgToday(batch.organizationId);
  const upcoming = await Lecture.find({
    organizationId: batch.organizationId, batchId: batch._id, status: "scheduled", date: { $gte: today }, eligibleStudents: { $exists: true },
  }).distinct("_id");
  if (!upcoming.length) return;
  const marked = new Set((await LectureAttendance.find({ lectureId: { $in: upcoming } }).distinct("lectureId")).map(String));
  const open = { _id: { $in: upcoming.filter((id) => !marked.has(String(id))) } };
  if (added.length) await Lecture.updateMany(open, { $addToSet: { eligibleStudents: { $each: added } } });
  if (removed.length) await Lecture.updateMany(open, { $pull: { eligibleStudents: { $in: removed } } });
}

// `added` / `removed`: student ids whose membership of `batch` has just changed.
async function recordBatchChange(batch, added, removed, byUserId) {
  if (!added.length && !removed.length) return;
  const event = (kind) => (studentId) => ({ organizationId: batch.organizationId, studentId, kind, batchId: batch._id, byUserId });
  await StudentAssignment.insertMany([...added.map(event("batch_added")), ...removed.map(event("batch_removed"))]);
  await syncUpcomingLectures(batch, added, removed);
}

async function assignmentHistory(organizationId, studentId) {
  const history = await StudentAssignment.find({ organizationId, studentId })
    .sort({ createdAt: -1 }).limit(200)
    .populate("batchId", "batchName").populate("courseId", "title").populate("teacherId", "firstName lastName")
    .populate("previousTeacherId", "firstName lastName").populate("byUserId", "firstName lastName")
    .lean();
  return history.map((h) => ({
    _id: h._id, kind: h.kind, createdAt: h.createdAt,
    batch: h.batchId?.batchName || "", course: h.courseId?.title || "",
    teacher: name(h.teacherId), previousTeacher: name(h.previousTeacherId), by: name(h.byUserId),
  }));
}

module.exports = { recordBatchChange, assignmentHistory };
