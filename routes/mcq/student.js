const express = require("express");
const multer = require("multer");
const { keepContext } = require("../../utils/tenancy");
const McqTest = require("../../models/McqTest");
const McqQuestion = require("../../models/McqQuestion");
const McqTestAssignment = require("../../models/McqTestAssignment");
const McqAttempt = require("../../models/McqAttempt");
const { asyncHandler } = require("../../middleware/errorHandler");
const { createNotification } = require("../../utils/notifier");
const { uploadScreenshot, deleteScreenshotSafely } = require("../../utils/mcq/mediaStorage");
const {
  assertTakeable, effectiveStatus, attemptDeadline, isPastDeadline, resultsVisible, shuffle, scorePaper,
} = require("../../utils/mcq/testRules");
const {
  httpError, requireTaker, isObjectId, sameId, fullName, findOrgTest, VIOLATION_TYPES, VIOLATION_REASONS,
} = require("../../utils/mcq/scope");

const router = express.Router();

router.use(requireTaker);

const MAX_SCREENSHOT_BYTES = 6 * 1024 * 1024;
const screenshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SCREENSHOT_BYTES, files: 1 },
});

// A rejected screenshot (too large, wrong type, unreadable) must never cost the
// student the warning itself: the violation is recorded either way.
const optionalScreenshot = keepContext((req, res, next) => {
  screenshotUpload.single("screenshot")(req, res, (err) => {
    if (err) {
      req.file = undefined;
      req.screenshotProblem = err.code === "LIMIT_FILE_SIZE"
        ? "Screenshot was larger than 6 MB and was not saved"
        : "Screenshot could not be read and was not saved";
    }
    next();
  });
});

// Content check: png, jpeg or webp only, whatever the client claimed.
function looksLikeImage(buffer) {
  if (!buffer || buffer.length < 12) return false;
  const png = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const webp = buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  return png || jpeg || webp;
}

// What a taker may see of an attempt: the result only once the test's publish
// rule allows it. The frozen paper (with answers) is never exposed.
function takerView(attempt, test) {
  const json = attempt.toObject ? attempt.toObject() : { ...attempt };
  delete json.paper;
  delete json.isOpen;
  const visible = !attempt.submittedAt || resultsVisible(test);
  if (!visible) {
    json.score = null;
    json.totalMarks = null;
    json.answers = [];
  }
  json.resultsHidden = !!attempt.submittedAt && !visible;
  return json;
}

router.get("/assignments", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const assignments = await McqTestAssignment.find({ organizationId, studentId: req.user._id })
    .populate("testId")
    .sort({ assignedAt: -1 });
  const live = assignments.filter((a) => a.testId && !a.testId.isDeleted);

  const used = await McqAttempt.aggregate([
    { $match: { organizationId, studentId: req.user._id, submittedAt: { $ne: null }, testId: { $in: live.map((a) => a.testId._id) } } },
    { $group: { _id: "$testId", count: { $sum: 1 } } },
  ]);
  const usedMap = new Map(used.map((u) => [String(u._id), u.count]));

  res.json(live.map((a) => {
    const test = a.testId.toObject();
    delete test.questions;
    delete test.shareToken;
    test.status = effectiveStatus(a.testId);
    return { ...a.toObject(), testId: test._id, test, attemptsUsed: usedMap.get(String(test._id)) || 0 };
  }));
}));

async function loadTestQuestions(test) {
  const questions = await McqQuestion.find({ _id: { $in: test.questions.map((q) => q.questionId) }, isDeleted: false });
  const map = new Map(questions.map((q) => [String(q._id), q]));
  return [...test.questions]
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map((tq) => map.get(String(tq.questionId)))
    .filter(Boolean);
}

async function buildPaper(test) {
  const questions = await loadTestQuestions(test);
  if (questions.length === 0) throw httpError(400, "This test has no questions yet");
  const paper = questions.map((q) => ({
    questionId: String(q._id), questionText: q.questionText, options: q.options,
    correctAnswer: q.correctAnswer, marks: q.marks, negativeMarks: q.negativeMarks,
  }));
  return test.randomize ? shuffle(paper) : paper;
}

// Marks an assignment after an attempt ends: finished once attempts run out,
// otherwise open for another go.
async function syncAssignment(attempt, maxAttempts) {
  const submitted = await McqAttempt.countDocuments({ testId: attempt.testId, studentId: attempt.studentId, submittedAt: { $ne: null } });
  await McqTestAssignment.updateOne(
    { testId: attempt.testId, studentId: attempt.studentId },
    { status: submitted >= maxAttempts ? "COMPLETED" : "ASSIGNED" }
  );
}

// Closes an attempt whose time ran out without a submission. Nothing the
// student sends after the deadline is scored.
async function finalizeExpired(attemptId, paper, test, submittedAt) {
  const { score, totalMarks, snapshots } = scorePaper(paper || [], []);
  const closed = await McqAttempt.findOneAndUpdate(
    { _id: attemptId, submittedAt: null },
    { $set: { score, totalMarks, answers: snapshots, submittedAt, timedOut: true }, $unset: { isOpen: "" } },
    { new: true }
  );
  if (closed) await syncAssignment(closed, test.maxAttempts);
  return closed;
}

router.post("/tests/:id/start", asyncHandler(async (req, res) => {
  const test = await findOrgTest(req.params.id, req.user.organizationId);
  assertTakeable(test);

  const assignment = await McqTestAssignment.findOne({ testId: test._id, studentId: req.user._id });
  if (!assignment) throw httpError(403, "This test is not assigned to you");

  const openFilter = { testId: test._id, studentId: req.user._id, submittedAt: null };
  let attempt = await McqAttempt.findOne(openFilter).select("+paper");

  if (attempt) {
    // Attempts started before deadlines were stored get one derived now.
    if (!attempt.expiresAt) attempt.expiresAt = attemptDeadline(test, attempt.startedAt);
    if (isPastDeadline(attempt.expiresAt)) {
      await finalizeExpired(attempt._id, attempt.paper, test, attempt.expiresAt);
      attempt = null;
    }
  }

  if (!attempt) {
    const submittedCount = await McqAttempt.countDocuments({ testId: test._id, studentId: req.user._id, submittedAt: { $ne: null } });
    if (submittedCount >= test.maxAttempts) throw httpError(400, "Maximum attempts reached");
    const startedAt = new Date();
    try {
      attempt = await McqAttempt.create({
        organizationId: req.user.organizationId,
        testId: test._id,
        studentId: req.user._id,
        isHomeTest: assignment.allowHomeTest,
        startedAt,
        expiresAt: attemptDeadline(test, startedAt),
        paper: await buildPaper(test),
        isOpen: true,
      });
      attempt = await McqAttempt.findById(attempt._id).select("+paper");
    } catch (err) {
      // A parallel request (double click, second tab) won the race.
      if (err.code !== 11000) throw err;
      attempt = await McqAttempt.findOne(openFilter).select("+paper");
      if (!attempt) throw err;
    }
  } else if (!attempt.paper || attempt.paper.length === 0) {
    attempt.paper = await buildPaper(test);
    attempt.isOpen = true;
    await attempt.save();
  } else if (!attempt.isOpen) {
    attempt.isOpen = true;
    await attempt.save();
  }

  await McqTestAssignment.updateOne({ _id: assignment._id, status: { $ne: "COMPLETED" } }, { status: "IN_PROGRESS" });

  // The paper is served from the frozen snapshot: same questions, same order, no answers.
  const questions = attempt.paper.map((q) => ({
    _id: q.questionId, questionText: q.questionText, options: q.options, marks: q.marks, negativeMarks: q.negativeMarks,
  }));
  const remainingMs = new Date(attempt.expiresAt).getTime() - Date.now();

  res.json({
    attemptId: attempt._id,
    test: { _id: test._id, title: test.title, duration: test.duration },
    questions,
    isHomeTest: attempt.isHomeTest,
    proctorWarningLimit: test.proctorWarningLimit,
    warningCount: attempt.proctorWarnings,
    timeRemaining: Math.max(0, Math.floor(remainingMs / 1000)),
    expiresAt: attempt.expiresAt,
  });
}));

async function loadOwnAttempt(req, { withPaper = false } = {}) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Attempt not found");
  const query = McqAttempt.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  const attempt = await (withPaper ? query.select("+paper") : query);
  if (!attempt) throw httpError(404, "Attempt not found");
  if (!sameId(attempt.studentId, req.user._id)) throw httpError(403, "Not authorized for this attempt");
  return attempt;
}

router.post("/attempts/:id/submit", asyncHandler(async (req, res) => {
  const attempt = await loadOwnAttempt(req, { withPaper: true });
  if (attempt.submittedAt) throw httpError(400, "Already submitted");
  const test = await McqTest.findById(attempt.testId);
  if (!test) throw httpError(404, "Test not found");

  const deadline = attempt.expiresAt || attemptDeadline(test, attempt.startedAt);
  const late = isPastDeadline(deadline);
  // Attempts begun before paper snapshots existed fall back to the live questions.
  const paper = attempt.paper && attempt.paper.length ? attempt.paper : await buildPaper(test);
  const { score, totalMarks, snapshots } = scorePaper(paper, late ? [] : req.body.answers);

  const saved = await McqAttempt.findOneAndUpdate(
    { _id: attempt._id, submittedAt: null },
    { $set: { score, totalMarks, answers: snapshots, submittedAt: late ? deadline : new Date(), timedOut: late }, $unset: { isOpen: "" } },
    { new: true }
  );
  if (!saved) throw httpError(400, "Already submitted");
  await syncAssignment(saved, test.maxAttempts);

  if (resultsVisible(test)) {
    await createNotification(req.user._id, req.user.organizationId, "mcq_result", "Result Published", `Your score for "${test.title}": ${saved.score}/${totalMarks}`, saved._id);
  }
  res.json(takerView(saved, test));
}));

router.post("/attempts/:id/proctor-warning", optionalScreenshot, asyncHandler(async (req, res) => {
  const attempt = await loadOwnAttempt(req);
  if (attempt.submittedAt) throw httpError(400, "Attempt already submitted");
  const violationType = String(req.body.violationType || "");
  if (!VIOLATION_TYPES.includes(violationType)) throw httpError(400, "Invalid violation type");
  const test = await McqTest.findById(attempt.testId);
  if (!test) throw httpError(404, "Test not found");

  const deadline = attempt.expiresAt || attemptDeadline(test, attempt.startedAt);
  if (isPastDeadline(deadline)) {
    await finalizeExpired(attempt._id, (await McqAttempt.findById(attempt._id).select("+paper")).paper, test, deadline);
    throw httpError(400, "This attempt has expired");
  }

  const reason = VIOLATION_REASONS[violationType];
  let screenshotFileId = null;
  let screenshotProblem = req.screenshotProblem || null;
  if (req.file && req.file.buffer?.length) {
    if (!looksLikeImage(req.file.buffer)) {
      screenshotProblem = "Screenshot was not a valid image and was not saved";
    } else {
      try {
        screenshotFileId = await uploadScreenshot(req.file.buffer, req.user.organizationId);
      } catch (err) {
        console.error("[mcq] screenshot upload failed:", err.message);
        screenshotProblem = "Screenshot could not be stored";
      }
    }
  }

  // One atomic update: concurrent violations each count exactly once, and an
  // attempt that was just submitted cannot pick up a warning.
  const updated = await McqAttempt.findOneAndUpdate(
    { _id: attempt._id, submittedAt: null },
    {
      $inc: { proctorWarnings: 1 },
      $set: { proctorStatus: "WARNED" },
      $push: { proctorLog: { type: violationType, timestamp: new Date(), message: `Warning: ${reason}`, screenshotFileId } },
    },
    { new: true }
  );
  if (!updated) {
    if (screenshotFileId) await deleteScreenshotSafely(screenshotFileId, req.user.organizationId);
    throw httpError(400, "Attempt already submitted");
  }

  const warningCount = updated.proctorWarnings;
  const limit = test.proctorWarningLimit;
  const exceeded = warningCount >= limit;
  const extra = screenshotProblem ? { screenshotSaved: false, screenshotWarning: screenshotProblem } : { screenshotSaved: !!screenshotFileId };

  await createNotification(
    req.user._id, req.user.organizationId, "mcq_warning",
    exceeded ? "Test Terminated" : `Proctoring Warning #${warningCount}`,
    exceeded
      ? `Your test "${test.title}" was terminated due to exceeding the proctoring warning limit (${limit} warnings). Last violation: ${reason}.`
      : `Warning ${warningCount}/${limit} on test "${test.title}": ${reason}. ${limit - warningCount} warning(s) remaining.`,
    attempt._id
  );

  if (exceeded) {
    const terminated = await McqAttempt.findOneAndUpdate(
      { _id: attempt._id, submittedAt: null },
      { $set: { proctorStatus: "FLAGGED", score: 0, totalMarks: 0, answers: [], submittedAt: new Date() }, $unset: { isOpen: "" } },
      { new: true }
    );
    if (terminated) await syncAssignment(terminated, test.maxAttempts);
    return res.json({ warningCount, warningLimit: limit, terminated: true, message: "Test terminated due to exceeding warning limit", ...extra });
  }

  res.json({ warningCount, warningLimit: limit, terminated: false, remaining: limit - warningCount, ...extra });
}));

router.get("/attempts", asyncHandler(async (req, res) => {
  const conditions = { organizationId: req.user.organizationId, studentId: req.user._id };
  if (req.query.testId && isObjectId(req.query.testId)) conditions.testId = req.query.testId;
  const attempts = await McqAttempt.find(conditions)
    .select("-answers -proctorLog")
    .populate({
      path: "testId",
      select: "title description createdBy publishRule resultsPublished endDate isDeleted",
      populate: { path: "createdBy", select: "firstName lastName" },
    })
    .sort({ startedAt: -1 })
    .limit(500);

  res.json(attempts.map((a) => {
    const test = a.testId;
    const json = a.toObject();
    const hidden = !!a.submittedAt && test && !resultsVisible(test);
    if (hidden) {
      json.score = null;
      json.totalMarks = null;
    }
    delete json.isOpen;
    return {
      ...json,
      testId: test?._id || a.testId,
      testTitle: test?.title || null,
      testDescription: test?.description || null,
      assignedBy: test?.createdBy ? fullName(test.createdBy) : null,
      resultsHidden: !!hidden,
    };
  }));
}));

router.get("/attempts/:id", asyncHandler(async (req, res) => {
  const attempt = await loadOwnAttempt(req);
  const test = await McqTest.findById(attempt.testId).select("title description publishRule resultsPublished endDate proctorWarningLimit");
  const json = test ? takerView(attempt, test) : attempt.toObject();
  res.json({
    ...json,
    test: test ? { _id: test._id, title: test.title, description: test.description, proctorWarningLimit: test.proctorWarningLimit } : undefined,
  });
}));

module.exports = router;
