const McqAttempt = require("../models/McqAttempt");
const { eachDatabase } = require("../utils/tenancy");
const McqSettings = require("../models/McqSettings");
const McqTest = require("../models/McqTest");
const McqTestAssignment = require("../models/McqTestAssignment");
const McqPublicSession = require("../models/McqPublicSession");
const McqExternalAttempt = require("../models/McqExternalAttempt");
const McqMediaCleanup = require("../models/McqMediaCleanup");
const { deleteScreenshot, deleteScreenshotSafely } = require("../utils/mcq/mediaStorage");
const { GRACE_MS, scorePaper } = require("../utils/mcq/testRules");

const DEFAULT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CLEANUP_FAILURES = 20;

// Deletes proctoring screenshots older than each organization's configured
// retention window (default 30 days), judged by when the violation happened.
// A failed deletion keeps the media id on the attempt, so tomorrow's run
// retries it instead of silently orphaning the image.
async function cleanupOldScreenshots() {
  try {
    const settings = await McqSettings.find().select("organizationId screenshotRetentionDays");
    const retention = new Map(settings.map((s) => [String(s.organizationId), s.screenshotRetentionDays || DEFAULT_RETENTION_DAYS]));

    const attempts = await McqAttempt.find({ "proctorLog.screenshotFileId": { $exists: true, $nin: [null, ""] } })
      .select("organizationId startedAt proctorLog");

    let deleted = 0;
    for (const attempt of attempts) {
      const days = retention.get(String(attempt.organizationId)) || DEFAULT_RETENTION_DAYS;
      let modified = false;
      for (const entry of attempt.proctorLog) {
        if (!entry.screenshotFileId) continue;
        const taken = new Date(entry.timestamp || attempt.startedAt).getTime();
        if (Date.now() - taken < days * DAY_MS) continue;
        try {
          await deleteScreenshot(entry.screenshotFileId, attempt.organizationId);
          entry.screenshotFileId = null;
          modified = true;
          deleted++;
        } catch (err) {
          console.error(`[mcq-retention] Failed to delete screenshot ${entry.screenshotFileId}:`, err.message);
        }
      }
      if (modified) {
        attempt.markModified("proctorLog");
        await attempt.save();
      }
    }
    if (deleted > 0) console.log(`[mcq-retention] Removed ${deleted} old proctoring screenshot(s)`);
  } catch (err) {
    console.error("[mcq-retention] Cleanup error:", err.message);
  }
}

// Retries media whose deletion failed when its attempt or test was removed.
async function retryQueuedMediaDeletions() {
  try {
    const queued = await McqMediaCleanup.find({ failures: { $lt: MAX_CLEANUP_FAILURES } }).limit(200);
    for (const item of queued) await deleteScreenshotSafely(item.mediaId, item.organizationId);
  } catch (err) {
    console.error("[mcq-retention] Retry error:", err.message);
  }
}

// Student attempts whose time ran out without a submission are closed with no
// answers scored, so they stop counting as "in progress" and the attempt
// allowance is honoured even if the student never returned.
async function closeExpiredAttempts() {
  try {
    const cutoff = new Date(Date.now() - GRACE_MS);
    const open = await McqAttempt.find({ submittedAt: null, expiresAt: { $ne: null, $lt: cutoff } }).select("+paper");
    for (const attempt of open) {
      const test = await McqTest.findById(attempt.testId).select("maxAttempts");
      const { score, totalMarks, snapshots } = scorePaper(attempt.paper || [], []);
      const closed = await McqAttempt.findOneAndUpdate(
        { _id: attempt._id, submittedAt: null },
        { $set: { score, totalMarks, answers: snapshots, submittedAt: attempt.expiresAt, timedOut: true }, $unset: { isOpen: "" } },
        { new: true }
      );
      if (!closed || !test) continue;
      const submitted = await McqAttempt.countDocuments({ testId: closed.testId, studentId: closed.studentId, submittedAt: { $ne: null } });
      await McqTestAssignment.updateOne(
        { testId: closed.testId, studentId: closed.studentId },
        { status: submitted >= test.maxAttempts ? "COMPLETED" : "ASSIGNED" }
      );
    }
  } catch (err) {
    console.error("[mcq-retention] Expired attempt sweep error:", err.message);
  }
}

// Same for no-login sessions: record the abandoned attempt with a zero score.
async function closeExpiredPublicSessions() {
  try {
    const cutoff = new Date(Date.now() - GRACE_MS);
    const open = await McqPublicSession.find({ status: "IN_PROGRESS", expiresAt: { $lt: cutoff } });
    for (const session of open) {
      const closed = await McqPublicSession.findOneAndUpdate(
        { _id: session._id, status: "IN_PROGRESS" },
        { $set: { status: "SUBMITTED" } },
        { new: true }
      );
      if (!closed) continue;
      const totalMarks = closed.questions.reduce((sum, q) => sum + q.marks, 0);
      await McqExternalAttempt.create({
        organizationId: closed.organizationId,
        studentName: closed.studentName,
        studentId: closed.studentId,
        testId: closed.testId,
        testTitle: closed.testTitle,
        score: 0,
        totalMarks,
        avgPercentage: 0,
        warningCount: closed.warningCount,
        status: "COMPLETED",
        submittedAt: closed.expiresAt,
        createdBy: closed.testCreatedBy,
      });
    }
  } catch (err) {
    console.error("[mcq-retention] Expired session sweep error:", err.message);
  }
}

// Persists the time-based status change of tests whose window has closed.
async function expireClosedTests() {
  try {
    await McqTest.updateMany({ status: "ACTIVE", endDate: { $ne: null, $lt: new Date() } }, { status: "EXPIRED" });
  } catch (err) {
    console.error("[mcq-retention] Test expiry error:", err.message);
  }
}

async function runFrequentJobs() {
  await closeExpiredAttempts();
  await closeExpiredPublicSessions();
  await expireClosedTests();
}

function startMcqJobs() {
  // Each run covers the shared database and every organization with its own.
  const daily = () => eachDatabase(async () => { await cleanupOldScreenshots(); await retryQueuedMediaDeletions(); }, "MCQ media cleanup");
  const frequent = () => eachDatabase(runFrequentJobs, "MCQ expiry");
  daily();
  frequent();
  setInterval(daily, DAY_MS);
  setInterval(frequent, 5 * 60 * 1000);
  console.log("[mcq-retention] MCQ background jobs started");
}

module.exports = { startMcqJobs, cleanupOldScreenshots, retryQueuedMediaDeletions, closeExpiredAttempts, closeExpiredPublicSessions, expireClosedTests };
