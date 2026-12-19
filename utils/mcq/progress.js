const McqTestAssignment = require("../../models/McqTestAssignment");
const McqAttempt = require("../../models/McqAttempt");
const { effectiveStatus, resultsVisible } = require("./testRules");

// One student's MCQ record, built from the existing assignments and attempts (no copy of
// either). `forStudent` hides marks the test hasn't published yet, as the student pages do.
async function mcqProgress(organizationId, studentId, { from = "", to = "", forStudent = false } = {}) {
  const assignments = await McqTestAssignment.find({ organizationId, studentId })
    .populate("testId", "title startDate endDate status publishRule resultsPublished isDeleted")
    .sort({ assignedAt: -1 }).limit(500).lean();
  const attempts = await McqAttempt.find({ organizationId, studentId })
    .select("testId score totalMarks startedAt submittedAt answers.isCorrect answers.selectedAnswer").sort({ startedAt: -1 }).limit(1000).lean();
  const inRange = (date) => (!from || date >= from) && (!to || date <= to);
  const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

  const tests = assignments.filter((a) => a.testId && !a.testId.isDeleted && inRange(day(a.assignedAt))).map((a) => {
    const mine = attempts.filter((t) => String(t.testId) === String(a.testId._id));
    const submitted = mine.filter((t) => t.submittedAt);
    const best = submitted.reduce((top, t) => (top && top.score >= t.score ? top : t), null);
    const visible = !forStudent || resultsVisible(a.testId);
    const open = effectiveStatus(a.testId) !== "EXPIRED";
    return {
      testId: a.testId._id, title: a.testId.title, assignedAt: a.assignedAt, endDate: a.testId.endDate,
      state: submitted.length ? "completed" : mine.length ? "attempted" : open ? "pending" : "missed",
      attempts: mine.length,
      lastAttemptAt: mine[0]?.startedAt || null,
      ...(best && visible ? { score: best.score, totalMarks: best.totalMarks, percentage: best.totalMarks ? Math.round((best.score / best.totalMarks) * 100) : 0 } : {}),
      ...(best && !visible ? { result: "not published yet" } : {}),
      // Every submitted attempt, kept for good (the MCQ module's own lists drop results after six months).
      history: visible ? submitted.map((t) => ({
        attemptId: t._id, submittedAt: t.submittedAt, score: t.score, totalMarks: t.totalMarks,
        percentage: t.totalMarks ? Math.round((t.score / t.totalMarks) * 100) : 0,
        totalQuestions: (t.answers || []).length,
        correct: (t.answers || []).filter((x) => x.isCorrect).length,
        incorrect: (t.answers || []).filter((x) => x.selectedAnswer !== null && !x.isCorrect).length,
      })) : [],
    };
  });
  const count = (state) => tests.filter((t) => t.state === state).length;
  return {
    assigned: tests.length, completed: count("completed"), attempted: count("attempted") + count("completed"),
    pending: count("pending"), missed: count("missed"), tests,
  };
}

module.exports = { mcqProgress };
