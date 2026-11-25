const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
let questions;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  const items = Array.from({ length: 10 }, (_, i) => ({ subject: "Math", topic: "Basics", questionText: `What is ${i} + 2?`, options: ["a", "b", "c", "d"], correctAnswer: 1, marks: 1 }));
  questions = (await ok(api.post("/api/mcq/questions/bulk", { token: w.teacher1.token, body: { questions: items } }), 201)).questions;
});

after(async () => {
  if (server) await server.stop();
});

const makeTest = (token, title, extra = {}) => ok(api.post("/api/mcq/tests", { token, body: { title, duration: 20, maxAttempts: 1, questionIds: questions.map((q) => q._id), ...extra } }), 201);

// The 9.2 workflow end to end, using only the existing MCQ endpoints, then the new progress view.
describe("MCQ assignment and progress", () => {
  let teacherTest;
  let adminTest;

  test("a teacher and an admin each assign a test to the same student", async () => {
    teacherTest = await makeTest(w.teacher1.token, "Teacher quiz", { publishRule: "MANUAL" });
    adminTest = await makeTest(w.adminA, "Admin quiz");
    await ok(api.post(`/api/mcq/tests/${teacherTest._id}/assign`, { token: w.teacher1.token, body: { studentIds: [w.s1.user._id] } }), 201);
    await ok(api.post(`/api/mcq/tests/${adminTest._id}/assign`, { token: w.adminA, body: { studentIds: [w.s1.user._id] } }), 201);
  });

  test("the student sees both assigned tests with their own login, and nobody else's", async () => {
    const mine = await ok(api.get("/api/mcq/student/assignments", { token: w.s1.token }));
    const titles = JSON.stringify(mine);
    assert.ok(titles.includes("Teacher quiz") && titles.includes("Admin quiz"), titles.slice(0, 300));
    const theirs = await ok(api.get("/api/mcq/student/assignments", { token: w.s2.token }));
    assert.ok(!JSON.stringify(theirs).includes("Teacher quiz"));
  });

  test("the student completes one test and the result is saved against their account", async () => {
    const start = await ok(api.post(`/api/mcq/student/tests/${teacherTest._id}/start`, { token: w.s1.token }));
    await ok(api.post(`/api/mcq/student/attempts/${start.attemptId}/submit`, { token: w.s1.token, body: { answers: start.questions.map((q) => ({ questionId: q._id, selectedAnswer: 1 })) } }));
    const attempts = await ok(api.get(`/api/mcq/attempts?testId=${teacherTest._id}`, { token: w.teacher1.token }));
    const list = attempts.attempts || attempts;
    const row = list.find((a) => String(a.studentId?._id || a.studentId) === w.s1.user._id);
    assert.ok(row, JSON.stringify(list).slice(0, 300));
    assert.equal(row.score, 10);
  });

  test("progress shows assigned, completed and pending; unpublished marks stay hidden from the student", async () => {
    const own = (await ok(api.get("/api/progress/me", { token: w.s1.token }))).mcq;
    assert.equal(own.assigned, 2);
    assert.equal(own.completed, 1);
    assert.equal(own.pending, 1);
    const done = own.tests.find((t) => t.title === "Teacher quiz");
    assert.equal(done.score, undefined);
    assert.equal(done.result, "not published yet");

    const staff = (await ok(api.get(`/api/progress/students/${w.s1.user._id}`, { token: w.teacher1.token }))).mcq;
    assert.equal(staff.tests.find((t) => t.title === "Teacher quiz").score, 10, "the teacher sees the mark");

    await ok(api.post(`/api/mcq/tests/${teacherTest._id}/publish-results`, { token: w.teacher1.token, body: {} }));
    const published = (await ok(api.get("/api/progress/me", { token: w.s1.token }))).mcq.tests.find((t) => t.title === "Teacher quiz");
    assert.equal(published.score, 10);
    assert.equal(published.percentage, 100);
  });

  test("another student can't read this student's MCQ progress", async () => {
    assert.equal((await api.get(`/api/progress/students/${w.s1.user._id}`, { token: w.s2.token })).status, 403);
    assert.equal((await api.get(`/api/members/${w.s1.user._id}/profile`, { token: w.s2.token })).status, 404);
  });
});
