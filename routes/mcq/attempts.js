const express = require("express");
const McqAttempt = require("../../models/McqAttempt");
const McqTest = require("../../models/McqTest");
const User = require("../../models/User");
const { asyncHandler } = require("../../middleware/errorHandler");
const { logActivity } = require("../../utils/activityLogger");
const { deleteAttemptScreenshots, deleteScreenshotSafely } = require("../../utils/mcq/mediaStorage");
const {
  httpError, isAdmin, requireStaff, isObjectId, fullName, getDateFilter, accessibleTestIds, canAccessTest, escapeRegex, TAKER_ROLES,
} = require("../../utils/mcq/scope");

const router = express.Router();

router.use(requireStaff);

// Staff view of submitted attempts across the organization (scoped to
// accessible tests for non-admin staff).
router.get("/", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const conditions = { organizationId, submittedAt: { $ne: null } };

  const scoped = await accessibleTestIds(req.user);
  if (scoped) conditions.testId = { $in: scoped };
  if (req.query.studentId && isObjectId(req.query.studentId)) conditions.studentId = req.query.studentId;

  const dateFilter = getDateFilter(req.query.period || "all");
  if (dateFilter) conditions.submittedAt = { $ne: null, $gte: dateFilter.start, $lte: dateFilter.end };

  if (req.query.search) {
    const regex = { $regex: escapeRegex(req.query.search), $options: "i" };
    const matching = await User.find({ organizationId, role: { $in: TAKER_ROLES }, $or: [{ firstName: regex }, { lastName: regex }, { email: regex }] }).distinct("_id");
    conditions.studentId = conditions.studentId ? conditions.studentId : { $in: matching };
  }

  const attempts = await McqAttempt.find(conditions)
    .select("-answers -proctorLog")
    .populate("studentId", "firstName lastName email")
    .populate("testId", "title description createdBy")
    .sort({ submittedAt: -1 })
    .limit(500);

  res.json(attempts.map((a) => ({
    _id: a._id,
    testId: a.testId?._id || a.testId,
    studentId: a.studentId?._id || a.studentId,
    startedAt: a.startedAt,
    submittedAt: a.submittedAt,
    score: a.score,
    totalMarks: a.totalMarks,
    proctorStatus: a.proctorStatus,
    proctorWarnings: a.proctorWarnings,
    studentName: fullName(a.studentId),
    studentEmail: a.studentId?.email || "",
    testTitle: a.testId?.title || "Deleted test",
    testDescription: a.testId?.description || "",
  })));
}));

async function loadAttempt(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Attempt not found");
  const attempt = await McqAttempt.findOne({ _id: req.params.id, organizationId: req.user.organizationId })
    .populate("studentId", "firstName lastName email")
    .populate("testId", "title description createdBy proctorWarningLimit isDeleted");
  if (!attempt) throw httpError(404, "Attempt not found");
  if (!isAdmin(req.user)) {
    const test = attempt.testId && attempt.testId._id ? attempt.testId : await McqTest.findById(attempt.testId);
    if (!test || !(await canAccessTest(test, req.user))) throw httpError(403, "Forbidden");
  }
  return attempt;
}

router.get("/:id", asyncHandler(async (req, res) => {
  const attempt = await loadAttempt(req);
  const student = attempt.studentId;
  const test = attempt.testId;
  res.json({
    ...attempt.toObject(),
    studentId: student?._id || student,
    testId: test?._id || test,
    student: student?._id ? { _id: student._id, name: fullName(student), email: student.email } : undefined,
    test: test?._id ? { _id: test._id, title: test.title, description: test.description, proctorWarningLimit: test.proctorWarningLimit } : undefined,
  });
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const attempt = await loadAttempt(req);
  await deleteAttemptScreenshots(attempt);
  await attempt.deleteOne();
  await logActivity(req.user._id, req.user.organizationId, "mcq_attempt_deleted", `Deleted MCQ attempt ${attempt._id}`, req.ip);
  res.json({ success: true });
}));

router.delete("/:id/screenshots/:fileId", asyncHandler(async (req, res) => {
  const attempt = await loadAttempt(req);
  const { fileId } = req.params;
  const entry = attempt.proctorLog.find((e) => e.screenshotFileId === fileId);
  if (!entry) throw httpError(404, "Screenshot not found in attempt");
  await deleteScreenshotSafely(fileId, req.user.organizationId);
  entry.screenshotFileId = null;
  attempt.markModified("proctorLog");
  await attempt.save();
  res.json({ success: true });
}));

module.exports = router;
