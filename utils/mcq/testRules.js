const { httpError } = require("./scope");

// Submissions arriving this long after the deadline are still accepted, to
// absorb network latency and clock skew between the browser and the server.
const GRACE_MS = 45 * 1000;

// The status a taker experiences right now. Stored status is the teacher's
// intent; the availability window turns it into what is actually open.
function effectiveStatus(test, now = new Date()) {
  let status = test.status;
  if (status === "SCHEDULED") status = !test.startDate || now >= test.startDate ? "ACTIVE" : "SCHEDULED";
  if (status === "ACTIVE") {
    if (test.startDate && now < test.startDate) return "SCHEDULED";
    if (test.endDate && now > test.endDate) return "EXPIRED";
  }
  return status;
}

// Throws unless takers may start the test right now.
function assertTakeable(test, now = new Date()) {
  const status = effectiveStatus(test, now);
  if (status === "ACTIVE") return;
  if (status === "SCHEDULED") throw httpError(400, "This test has not opened yet");
  if (status === "EXPIRED") throw httpError(400, "This test is closed");
  throw httpError(400, "Test is not active");
}

// An attempt ends at start + duration, and never after the test closes.
function attemptDeadline(test, startedAt) {
  const byDuration = new Date(startedAt).getTime() + test.duration * 60 * 1000;
  const closes = test.endDate ? new Date(test.endDate).getTime() : Infinity;
  return new Date(Math.min(byDuration, closes));
}

const isPastDeadline = (expiresAt, now = new Date()) => !!expiresAt && now.getTime() > new Date(expiresAt).getTime() + GRACE_MS;

// INSTANT: right after submitting. MANUAL: once a teacher publishes.
// SCHEDULED: when the test closes (or once a teacher publishes early).
function resultsVisible(test, now = new Date()) {
  if (test.publishRule === "INSTANT") return true;
  if (test.resultsPublished) return true;
  if (test.publishRule === "SCHEDULED") return !test.endDate || now > test.endDate;
  return false;
}

// Fisher-Yates; a biased comparator sort is not a fair shuffle.
function shuffle(items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Scores answers against a frozen paper. Unanswered or out-of-range answers
// earn nothing; the total never goes below zero.
function scorePaper(paper, answers) {
  const byQuestion = new Map((Array.isArray(answers) ? answers : []).map((a) => [String(a?.questionId), a?.selectedAnswer]));
  let score = 0;
  let totalMarks = 0;
  const snapshots = paper.map((q) => {
    totalMarks += q.marks;
    const raw = byQuestion.get(String(q.questionId));
    const selectedAnswer = Number.isInteger(raw) && raw >= 0 && raw < q.options.length ? raw : null;
    const isCorrect = selectedAnswer !== null && selectedAnswer === q.correctAnswer;
    let marksAwarded = 0;
    if (selectedAnswer !== null) {
      marksAwarded = isCorrect ? q.marks : -q.negativeMarks;
      score += marksAwarded;
    }
    return {
      questionId: String(q.questionId), questionText: q.questionText, options: q.options,
      selectedAnswer, correctAnswer: q.correctAnswer, marks: q.marks, negativeMarks: q.negativeMarks, marksAwarded, isCorrect,
    };
  });
  return { score: Math.max(0, score), totalMarks, snapshots };
}

module.exports = { GRACE_MS, effectiveStatus, assertTakeable, attemptDeadline, isPastDeadline, resultsVisible, shuffle, scorePaper };
