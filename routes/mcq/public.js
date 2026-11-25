const express = require("express");
const McqTest = require("../../models/McqTest");
const Organization = require("../../models/Organization");
const McqQuestion = require("../../models/McqQuestion");
const McqSettings = require("../../models/McqSettings");
const McqExternalStudent = require("../../models/McqExternalStudent");
const McqExternalAttempt = require("../../models/McqExternalAttempt");
const McqPublicSession = require("../../models/McqPublicSession");
const { asyncHandler } = require("../../middleware/errorHandler");
const { routeByRecord } = require("../../utils/tenancy");
const { assertTakeable, attemptDeadline, isPastDeadline, shuffle, scorePaper } = require("../../utils/mcq/testRules");
const { httpError, VIOLATION_TYPES } = require("../../utils/mcq/scope");

// Public (no-login) test taking via a test's share token. No auth middleware
// is applied here; everything is scoped through the token's test. Sessions and
// completions are stored in MongoDB, so a restart or a second server instance
// cannot reset a timer or let a student take the test again.
const router = express.Router();
// A share link may belong to an organization with its own database.
router.param("shareToken", routeByRecord("McqTest", (token) => (token && token.length <= 128 ? { shareToken: token } : null)));

async function shareTest(shareToken) {
  const token = String(shareToken || "");
  if (!/^[a-f0-9]{32}$/.test(token)) throw httpError(404, "Test not found");
  const test = await McqTest.findOne({ shareToken: token, isDeleted: false });
  if (!test) throw httpError(404, "Test not found");
  // A share link stops working while the organization has MCQ switched off.
  const org = await Organization.findById(test.organizationId).select("features").lean();
  if (org?.features?.mcq === false) throw httpError(404, "Test not found");
  return test;
}

async function takeableTest(shareToken) {
  const test = await shareTest(shareToken);
  assertTakeable(test);
  return test;
}

const publicQuestion = (q) => ({ _id: q.questionId, questionText: q.questionText, options: q.options, marks: q.marks, negativeMarks: q.negativeMarks });

function readStudentId(req) {
  const studentId = String(req.body.studentId || "").trim().toUpperCase();
  if (!studentId) throw httpError(400, "Student ID is required");
  if (studentId.length > 40) throw httpError(400, "Invalid Student ID");
  return studentId;
}

router.get("/test/:shareToken/info", asyncHandler(async (req, res) => {
  const test = await takeableTest(req.params.shareToken);
  res.json({
    title: test.title,
    description: test.description,
    duration: test.duration,
    questionCount: test.questions.length,
    proctorWarningLimit: test.proctorWarningLimit,
  });
}));

function recordExternalAttempt(session, score, totalMarks, status) {
  return McqExternalAttempt.create({
    organizationId: session.organizationId,
    studentName: session.studentName,
    studentId: session.studentId,
    testId: session.testId,
    testTitle: session.testTitle,
    score,
    totalMarks,
    avgPercentage: totalMarks > 0 ? Math.round((score / totalMarks) * 100) : 0,
    warningCount: session.warningCount,
    status,
    submittedAt: new Date(),
    createdBy: session.testCreatedBy,
  });
}

const resumePayload = (session) => ({
  test: { title: session.testTitle, duration: session.duration },
  questions: session.questions.map(publicQuestion),
  timeRemaining: Math.max(0, Math.floor((new Date(session.expiresAt).getTime() - Date.now()) / 1000)),
  proctorWarningLimit: session.warningLimit,
  warningCount: session.warningCount,
  studentName: session.studentName,
});

router.post("/test/:shareToken/start", asyncHandler(async (req, res) => {
  const studentId = readStudentId(req);
  const test = await takeableTest(req.params.shareToken);

  const student = await McqExternalStudent.findOne({ organizationId: test.organizationId, studentId });
  if (!student) throw httpError(404, "Invalid Student ID");

  // A completion on record blocks a retake even if the session document is gone.
  const completed = await McqExternalAttempt.exists({ organizationId: test.organizationId, testId: test._id, studentId });
  if (completed) throw httpError(400, "You have already completed this test");

  let session = await McqPublicSession.findOne({ testId: test._id, studentId });
  if (session) {
    if (session.status !== "IN_PROGRESS") throw httpError(400, "You have already completed this test");
    return res.json(resumePayload(session));
  }

  const questionDocs = await McqQuestion.find({ _id: { $in: test.questions.map((q) => q.questionId) }, isDeleted: false });
  const map = new Map(questionDocs.map((q) => [String(q._id), q]));
  let questions = [...test.questions]
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map((tq) => map.get(String(tq.questionId)))
    .filter(Boolean)
    .map((q) => ({ questionId: String(q._id), questionText: q.questionText, options: q.options, marks: q.marks, negativeMarks: q.negativeMarks, correctAnswer: q.correctAnswer }));
  if (questions.length === 0) throw httpError(400, "This test has no questions yet");
  if (test.randomize) questions = shuffle(questions);

  const settings = await McqSettings.findOne({ organizationId: test.organizationId });
  const startedAt = new Date();
  try {
    session = await McqPublicSession.create({
      organizationId: test.organizationId,
      testId: test._id,
      testTitle: test.title,
      testCreatedBy: test.createdBy,
      studentId,
      studentName: student.name,
      startedAt,
      expiresAt: attemptDeadline(test, startedAt),
      duration: test.duration,
      warningLimit: settings?.proctorWarningLimit || test.proctorWarningLimit,
      questions,
    });
  } catch (err) {
    // Two simultaneous starts: the second resumes the first.
    if (err.code !== 11000) throw err;
    session = await McqPublicSession.findOne({ testId: test._id, studentId });
    if (!session || session.status !== "IN_PROGRESS") throw httpError(400, "You have already completed this test");
  }
  res.json(resumePayload(session));
}));

async function openSession(req) {
  const studentId = readStudentId(req);
  const test = await shareTest(req.params.shareToken);
  const session = await McqPublicSession.findOne({ testId: test._id, studentId });
  if (!session) throw httpError(404, "No active test session found");
  if (session.status === "SUBMITTED") throw httpError(400, "Already submitted");
  if (session.status === "TERMINATED") throw httpError(400, "Test was terminated");
  return session;
}

// Moves an in-progress session to a final state exactly once; the loser of a
// race (double submit) gets null and must not record a second result.
function closeSession(session, status) {
  return McqPublicSession.findOneAndUpdate({ _id: session._id, status: "IN_PROGRESS" }, { $set: { status } }, { new: true });
}

router.post("/test/:shareToken/submit", asyncHandler(async (req, res) => {
  const session = await openSession(req);
  // Answers that arrive after the deadline are not scored.
  const late = isPastDeadline(session.expiresAt);
  const { score, totalMarks } = scorePaper(session.questions, late ? [] : req.body.answers);

  const closed = await closeSession(session, "SUBMITTED");
  if (!closed) throw httpError(400, "Already submitted");

  const saved = await recordExternalAttempt(closed, score, totalMarks, "COMPLETED");
  res.json({
    studentName: closed.studentName,
    testTitle: closed.testTitle,
    submittedAt: saved.submittedAt.toISOString(),
    score,
    totalMarks,
    avgPercentage: saved.avgPercentage,
    warningCount: closed.warningCount,
    timedOut: late,
  });
}));

router.post("/test/:shareToken/warning", asyncHandler(async (req, res) => {
  const violationType = String(req.body.violationType || "");
  if (!VIOLATION_TYPES.includes(violationType)) throw httpError(400, "Invalid violation type");
  const session = await openSession(req);
  if (isPastDeadline(session.expiresAt)) throw httpError(400, "This attempt has expired");

  const updated = await McqPublicSession.findOneAndUpdate(
    { _id: session._id, status: "IN_PROGRESS" },
    { $inc: { warningCount: 1 } },
    { new: true }
  );
  if (!updated) throw httpError(400, "Test already finished");

  if (updated.warningCount >= updated.warningLimit) {
    const closed = await closeSession(updated, "TERMINATED");
    if (closed) {
      const totalMarks = closed.questions.reduce((sum, q) => sum + q.marks, 0);
      await recordExternalAttempt(closed, 0, totalMarks, "TERMINATED");
    }
    return res.json({ warningCount: updated.warningCount, warningLimit: updated.warningLimit, terminated: true, message: "Test terminated due to exceeding warning limit" });
  }
  res.json({ warningCount: updated.warningCount, warningLimit: updated.warningLimit, terminated: false, remaining: updated.warningLimit - updated.warningCount });
}));

module.exports = router;
