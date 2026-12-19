// MCQ results stay in the module's lists for six months after submission. Students who never
// submitted an exam are not listed. The student's profile keeps every result.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
const attemptIds = {};

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const monthsAgo = (n) => { const d = new Date(); d.setMonth(d.getMonth() - n); return d; };

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  const items = Array.from({ length: 10 }, (_, i) => ({ subject: "Math", topic: "Basics", questionText: `What is ${i} + 2?`, options: ["a", "b", "c", "d"], correctAnswer: 1, marks: 1 }));
  const questions = (await ok(api.post("/api/mcq/questions/bulk", { token: w.adminA, body: { questions: items } }), 201)).questions;

  // s1 submits three exams; s2 only starts one and never submits.
  for (const label of ["today", "fiveMonths", "sevenMonths", "unsubmitted"]) {
    const t = await ok(api.post("/api/mcq/tests", { token: w.adminA, body: { title: `Quiz ${label}`, duration: 20, maxAttempts: 1, questionIds: questions.map((q) => q._id) } }), 201);
    const student = label === "unsubmitted" ? w.s2 : w.s1;
    await ok(api.post(`/api/mcq/tests/${t._id}/assign`, { token: w.adminA, body: { studentIds: [student.user._id] } }), 201);
    const start = await ok(api.post(`/api/mcq/student/tests/${t._id}/start`, { token: student.token }));
    attemptIds[label] = start.attemptId;
    if (label === "unsubmitted") continue;
    const answers = start.questions.map((q, i) => ({ questionId: q._id, selectedAnswer: i < 7 ? 1 : 2 }));
    await ok(api.post(`/api/mcq/student/attempts/${start.attemptId}/submit`, { token: student.token, body: { answers } }));
  }

  // Move two results back in time, as if they had been submitted months ago.
  const conn = await mongoose.createConnection(server.uri).asPromise();
  const attempts = conn.collection("mcqattempts");
  for (const [label, months] of [["fiveMonths", 5], ["sevenMonths", 7]]) {
    const at = monthsAgo(months);
    const { modifiedCount } = await attempts.updateOne({ _id: new mongoose.Types.ObjectId(attemptIds[label]) }, { $set: { submittedAt: at, startedAt: at } });
    assert.equal(modifiedCount, 1);
  }
  await conn.close();
});

after(async () => {
  if (server) await server.stop();
});

test("the student list shows only students with a submitted exam in the last six months", async () => {
  const rows = await ok(api.get("/api/mcq/dashboard/students", { token: w.adminA }));
  assert.deepEqual(rows.map((r) => r.studentId), [w.s1.user._id], "s2 only started an exam, and nobody else took one");
  assert.equal(rows[0].totalAttempts, 2, "the seven-month-old result is left out");
  assert.equal(rows[0].submitted, 2);
});

test("the results list shows today's and the five-month-old result, not the seven-month-old one", async () => {
  const rows = await ok(api.get("/api/mcq/attempts", { token: w.adminA }));
  assert.deepEqual(rows.map((r) => r.testTitle).sort(), ["Quiz fiveMonths", "Quiz today"]);
  const byStudent = await ok(api.get(`/api/mcq/attempts?studentId=${w.s1.user._id}&period=yearly`, { token: w.adminA }));
  assert.equal(byStudent.length, 2, "a longer period never brings back an expired result");
});

test("the student's profile keeps every result, with its marks unchanged", async () => {
  const profile = await ok(api.get(`/api/mcq/dashboard/students/${w.s1.user._id}`, { token: w.adminA }));
  assert.deepEqual(profile.attempts.map((a) => a.testTitle).sort(), ["Quiz fiveMonths", "Quiz sevenMonths", "Quiz today"]);
  for (const a of profile.attempts) {
    assert.deepEqual({ score: a.score, totalMarks: a.totalMarks, totalQuestions: a.totalQuestions, correct: a.correct, incorrect: a.incorrect, percentage: a.percentage },
      { score: 7, totalMarks: 10, totalQuestions: 10, correct: 7, incorrect: 3, percentage: 70 });
  }
  const old = profile.attempts.find((a) => a.testTitle === "Quiz sevenMonths");
  assert.ok(new Date(old.submittedAt) < monthsAgo(6));
  const detail = await ok(api.get(`/api/mcq/attempts/${attemptIds.sevenMonths}`, { token: w.adminA }));
  assert.equal(detail.score, 7, "the old attempt itself is still there");
  const page = await ok(api.get(`/api/members/${w.s1.user._id}/profile`, { token: w.adminA }));
  const kept = page.sections.mcq.tests.find((t) => t.title === "Quiz sevenMonths");
  assert.deepEqual({ ...kept.history[0], submittedAt: undefined },
    { attemptId: attemptIds.sevenMonths, submittedAt: undefined, score: 7, totalMarks: 10, percentage: 70, totalQuestions: 10, correct: 7, incorrect: 3 },
    "the profile page itself shows the old result in full");
  const none = await ok(api.get(`/api/mcq/dashboard/students/${w.s2.user._id}`, { token: w.adminA }));
  assert.equal(none.attempts.length, 0, "an unsubmitted exam is not a result");
});

test("the student still sees all of their own results, and other organizations see nothing", async () => {
  const own = await ok(api.get("/api/mcq/student/attempts", { token: w.s1.token }));
  assert.equal(JSON.stringify(own).includes("Quiz sevenMonths"), true);
  assert.equal((await api.get(`/api/mcq/dashboard/students/${w.s1.user._id}`, { token: w.adminB })).status, 404);
  assert.deepEqual(await ok(api.get("/api/mcq/dashboard/students", { token: w.adminB })), []);
});

test("report downloads still work", async () => {
  const all = await api.get("/api/mcq/dashboard/students/download/all-excel", { token: w.adminA });
  assert.equal(all.status, 200);
  const one = await api.get(`/api/mcq/dashboard/students/${w.s1.user._id}/download/word`, { token: w.adminA });
  assert.equal(one.status, 200);
});
