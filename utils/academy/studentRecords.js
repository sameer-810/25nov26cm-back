const Batch = require("../../models/Batch");
const Lecture = require("../../models/Lecture");
const FeeInvoice = require("../../models/FeeInvoice");
require("../../models/CourseTopic"); // registers the model LECTURE_VIEW populates
const { getOrgToday } = require("../orgTime");
const { withStatus, invoiceDetail, receiptDetail } = require("./fees");

// What a student may read. Each takes the student's id and never trusts one from
// a request: the caller passes req.user._id, or (for a parent route later) the id
// of a child it has already verified.

async function studentInvoices(organizationId, studentId) {
  const today = await getOrgToday(organizationId);
  const rows = await FeeInvoice.find({ organizationId, studentId, isActive: true }).sort({ dueDate: -1 }).limit(200).lean();
  // The import's review notes are for staff, not the student.
  return rows.map(({ reviewNotes: _staffOnly, ...row }) => withStatus(row, today));
}

const studentInvoice = (organizationId, studentId, invoiceId) => invoiceDetail(organizationId, invoiceId, { studentId });
const studentReceipt = (organizationId, studentId, paymentId) => receiptDetail(organizationId, paymentId, { studentId });

const LECTURE_VIEW = [
  { path: "batchId", select: "batchName" },
  { path: "teacherId", select: "firstName lastName" },
  { path: "topicId", select: "title subject" },
  { path: "coveredTopics.topicId", select: "title subject" },
];
// The lectures a staff member may open: teachers their own, managers those they created, admins all.
const lectureScope = (user) => ({
  organizationId: user.organizationId,
  isActive: true,
  ...(user.role === "teacher" ? { teacherId: user._id } : {}),
  ...(user.role === "manager" ? { createdBy: user._id } : {}),
});
const dateRange = ({ from, to }) => (from || to ? { date: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {});

async function studentBatchFilter(organizationId, studentId) {
  const batchIds = await Batch.find({ organizationId, students: studentId, isActive: true }).distinct("_id");
  return { organizationId, isActive: true, batchId: { $in: batchIds } };
}

async function studentLectures(organizationId, studentId, range = {}) {
  const filter = await studentBatchFilter(organizationId, studentId);
  return Lecture.find({ ...filter, ...dateRange(range) }).select("-createdBy").populate(LECTURE_VIEW)
    .sort({ date: 1, startTime: 1 }).limit(500).lean();
}

async function studentLecture(organizationId, studentId, lectureId) {
  const filter = await studentBatchFilter(organizationId, studentId);
  return Lecture.findOne({ ...filter, _id: lectureId }).select("-createdBy").populate(LECTURE_VIEW).lean();
}

const teacherLectures = (organizationId, teacherId, range = {}) => Lecture.find({ organizationId, teacherId, isActive: true, ...dateRange(range) })
  .select("-createdBy").populate(LECTURE_VIEW).sort({ date: 1, startTime: 1 }).limit(500).lean();

module.exports = { studentInvoices, studentInvoice, studentReceipt, studentLectures, studentLecture, teacherLectures, dateRange, lectureScope, LECTURE_VIEW };
