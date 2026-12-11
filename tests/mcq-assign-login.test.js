// MCQ assignment: searching students (name, part of a name, username, student ID), who each assigner
// may reach, duplicates, the student's side; and the admin's login-details list and password reset.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let abu;
let kaif;
let mcqTest;
let teacherTest;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const status = async (promise) => (await promise).status;
const search = (token, testId, q, extra = "") => ok(api.get(`/api/mcq/tests/${testId}/students?q=${encodeURIComponent(q)}${extra}`, { token }));
const ids = (result) => result.students.map((s) => String(s._id));

before(async () => {
  server = await startServer({ PUSH_DISABLED: "true" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  abu = await createUser(api, w.adminA, { username: `ak9001${w.tag}`, firstName: "Abu huzaifa", lastName: "Ansari", role: "student" });
  kaif = await createUser(api, w.adminA, { username: `ak9002${w.tag}`, firstName: "Kaif", lastName: "-", role: "student" });
  const items = Array.from({ length: 10 }, (_, i) => ({ subject: "IT", topic: "Basics", questionText: `Q ${i}?`, options: ["a", "b", "c", "d"], correctAnswer: 1, marks: 1 }));
  const { questions } = await ok(api.post("/api/mcq/questions/bulk", { token: w.adminA, body: { questions: items } }), 201);
  mcqTest = await ok(api.post("/api/mcq/tests", { token: w.adminA, body: { title: "Ai Mastery", duration: 30, maxAttempts: 1, questionIds: questions.map((q) => q._id) } }), 201);
  const { questions: own } = await ok(api.post("/api/mcq/questions/bulk", { token: w.teacher2.token, body: { questions: items } }), 201);
  teacherTest = await ok(api.post("/api/mcq/tests", { token: w.teacher2.token, body: { title: "Teacher two's", duration: 30, maxAttempts: 1, questionIds: own.map((q) => q._id) } }), 201);
  const course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `MCQ ${w.tag}` } }), 201);
  // Abu is in teacher two's batch but not assigned to them as their student.
  await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: course._id, teacherId: w.teacher2.user._id, batchName: "Evening IT", startDate: "2027-01-05", endDate: "2027-04-05", students: [abu.user._id] } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

describe("student search for assigning", () => {
  test("by full name, part of a name in any case, username and student ID", async () => {
    assert.deepEqual(ids(await search(w.adminA, mcqTest._id, "Abu huzaifa ansari")), [abu.user._id]);
    assert.ok(ids(await search(w.adminA, mcqTest._id, "HUZ")).includes(abu.user._id));
    assert.ok(ids(await search(w.adminA, mcqTest._id, "abu ans")).includes(abu.user._id), "words in any field");
    assert.deepEqual(ids(await search(w.adminA, mcqTest._id, `ak9002${w.tag}`)), [kaif.user._id]);
    const found = (await search(w.adminA, mcqTest._id, `ak9001${w.tag}`)).students[0];
    assert.equal(found.name, "Abu huzaifa Ansari");
    assert.deepEqual(found.batches, ["Evening IT"]);
    assert.ok(found.studentId, "the student ID is shown");
    assert.deepEqual(ids(await search(w.adminA, mcqTest._id, found.studentId)), [abu.user._id]);
  });

  test("pages instead of loading everyone", async () => {
    const page = await search(w.adminA, mcqTest._id, "", "&limit=1");
    assert.equal(page.students.length, 1);
    assert.ok(page.total >= 4 && page.pages === page.total);
  });

  test("a teacher finds the students of their batches as well as their assigned students, and no one else", async () => {
    const seen = ids(await search(w.teacher2.token, teacherTest._id, ""));
    assert.ok(seen.includes(abu.user._id), "batch student");
    assert.ok(!seen.includes(kaif.user._id) && !seen.includes(w.s1.user._id));
    assert.equal(await status(api.post(`/api/mcq/tests/${teacherTest._id}/assign`, { token: w.teacher2.token, body: { studentIds: [kaif.user._id] } })), 400);
    await ok(api.post(`/api/mcq/tests/${teacherTest._id}/assign`, { token: w.teacher2.token, body: { studentIds: [abu.user._id] } }), 201);
  });

  test("students can't search or assign", async () => {
    assert.equal(await status(api.get(`/api/mcq/tests/${mcqTest._id}/students`, { token: w.s1.token })), 403);
    assert.equal(await status(api.post(`/api/mcq/tests/${mcqTest._id}/assign`, { token: w.s1.token, body: { studentIds: [w.s1.user._id] } })), 403);
  });
});

describe("assigning", () => {
  test("several students at once; the test, a notification and the result reach each of them", async () => {
    await ok(api.post(`/api/mcq/tests/${mcqTest._id}/assign`, { token: w.adminA, body: { studentIds: [abu.user._id, kaif.user._id] } }), 201);
    for (const student of [abu, kaif]) {
      const list = await ok(api.get("/api/mcq/student/assignments", { token: student.token }));
      assert.ok(JSON.stringify(list).includes(String(mcqTest._id)), "the test is in their MCQ section");
      const inbox = (await ok(api.get("/api/notifications?limit=50", { token: student.token }))).notifications;
      assert.ok(inbox.some((n) => n.title === "New Test Assigned" && String(n.relatedId) === String(mcqTest._id)));
    }
    const start = await ok(api.post(`/api/mcq/student/tests/${mcqTest._id}/start`, { token: kaif.token }));
    const answers = start.questions.map((q) => ({ questionId: q._id, selectedAnswer: 1 }));
    const result = await ok(api.post(`/api/mcq/student/attempts/${start.attemptId}/submit`, { token: kaif.token, body: { answers } }));
    assert.ok(JSON.stringify(result).includes("10"), "scored on the server");
  });

  test("already assigned students are marked and never assigned twice", async () => {
    const found = (await search(w.adminA, mcqTest._id, "kaif")).students[0];
    assert.equal(found.assigned, true);
    assert.equal(await status(api.post(`/api/mcq/tests/${mcqTest._id}/assign`, { token: w.adminA, body: { studentIds: [kaif.user._id] } })), 400);
    const mixed = await ok(api.post(`/api/mcq/tests/${mcqTest._id}/assign`, { token: w.adminA, body: { studentIds: [kaif.user._id, w.s2.user._id] } }), 201);
    assert.deepEqual(mixed.alreadyAssigned, [kaif.user._id]);
    assert.equal(mixed.assignments.length, 1);
  });
});

describe("login details", () => {
  test("the admin sees real usernames, roles, status and sign-in names, never a password", async () => {
    const list = await ok(api.get("/api/users/login-details?limit=100", { token: w.adminA }));
    const row = list.users.find((u) => u.username === `ak9001${w.tag}`);
    assert.ok(row);
    assert.deepEqual(row.roles, ["student"]);
    assert.equal(row.isActive, true);
    assert.ok(row.loginIds.includes(row.username));
    assert.ok(row.createdAt);
    assert.ok(list.counts.active >= list.users.filter((u) => u.isActive).length);
    const text = JSON.stringify(list);
    assert.ok(!/password"|\$2[aby]\$/.test(text), "no password or hash");
    assert.equal((await ok(api.get(`/api/users/login-details?q=huzaifa`, { token: w.adminA }))).users.length, 1);
  });

  test("only admins see it", async () => {
    for (const token of [w.teacher1.token, w.s1.token]) assert.equal(await status(api.get("/api/users/login-details", { token })), 403);
  });

  test("a reset issues a temporary password once, signs the old session out and is logged without it", async () => {
    const { tempPassword } = await ok(api.post(`/api/users/${kaif.user._id}/reset-password`, { token: w.adminA }));
    assert.ok(tempPassword && tempPassword.length >= 8);
    assert.equal(await status(api.get("/api/mcq/student/assignments", { token: kaif.token })), 401);
    const login = await ok(api.post("/api/auth/login", { body: { username: `ak9002${w.tag}`, password: tempPassword } }));
    assert.ok(login.token);
    const row = (await ok(api.get(`/api/users/login-details?q=ak9002${w.tag}`, { token: w.adminA }))).users[0];
    assert.equal(row.mustChangePassword, true);
    const logs = await ok(api.get("/api/activity-logs?limit=100", { token: w.adminA }));
    const entry = (logs.logs || logs.data || logs).find((l) => l.action === "password_reset");
    assert.ok(entry && !entry.details.includes(tempPassword));
  });
});
