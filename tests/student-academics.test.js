// A student's courses and batches: assigning, transferring, history, and upcoming batches and lectures.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
let excel;
let web;
let morning; // active, s1 in it, one past lecture with attendance
let evening; // upcoming, starts next year

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const assign = (body, token = w.adminA) => api.post("/api/students/assign", { token, body });
const academics = async (student) => (await ok(api.get(`/api/members/${student.user._id}/profile`, { token: w.adminA }))).sections.student;
const members = async (batch) => (await ok(api.get(`/api/batches/${batch._id}`, { token: w.adminA }))).students.map((s) => String(s._id || s)).sort();
const lecture = (batch, date, title) => ok(api.post("/api/lectures", { token: w.teacher1.token, body: { batchId: batch._id, title, date, startTime: "10:00", endTime: "11:00" } }), 201);
const next = new Date().getFullYear() + 1;
const future = `${next}-03-02`;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  excel = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Excel ${w.tag}` } }), 201);
  web = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Web ${w.tag}` } }), 201);
  morning = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: excel._id, teacherId: w.teacher1.user._id, batchName: "Morning", startDate: "2026-10-01", endDate: "2026-12-31", students: [w.s1.user._id], status: "active",
  } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

describe("upcoming batches", () => {
  test("a batch starting in the future is created as upcoming, with a teacher and students, and is listed", async () => {
    evening = await ok(api.post("/api/batches", { token: w.adminA, body: {
      courseId: web._id, teacherId: w.teacher1.user._id, batchName: "Evening", startDate: `${next}-03-01`, endDate: `${next}-06-30`, students: [w.s1.user._id, w.s2.user._id],
    } }), 201);
    assert.equal(evening.status, "upcoming");
    assert.equal(evening.students.length, 2);
    const listed = (await ok(api.get("/api/batches", { token: w.adminA }))).find((b) => b._id === evening._id);
    assert.equal(listed.status, "upcoming");
    assert.equal(listed.teacherId._id, w.teacher1.user._id);
  });

  test("a batch without a start date is refused with a reason, not silently", async () => {
    const res = await api.post("/api/batches", { token: w.adminA, body: { courseId: web._id, batchName: "No date" } });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /start date/);
    const noEnd = await api.post("/api/batches", { token: w.adminA, body: { courseId: web._id, batchName: "No end", startDate: `${next}-03-01` } });
    assert.equal(noEnd.status, 400);
    assert.match(noEnd.body.message, /duration|end date/);
  });

  test("its lectures are scheduled ahead, seen by teacher and student, and attendance waits for the day", async () => {
    const ahead = await lecture(evening, future, "Kick-off");
    assert.ok((await ok(api.get("/api/lectures", { token: w.teacher1.token }))).some((l) => l._id === ahead._id));
    assert.ok((await ok(api.get("/api/lectures", { token: w.s2.token }))).some((l) => l._id === ahead._id));
    const early = await api.post(`/api/lectures/${ahead._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: w.s2.user._id, status: "present" }] } });
    assert.equal(early.status, 400, JSON.stringify(early.body));
  });

  test("a student who joins or leaves later is on, or off, the lectures still to come", async () => {
    await ok(api.put(`/api/batches/${evening._id}`, { token: w.adminA, body: { students: [w.s1.user._id] } }));
    const [ahead] = (await ok(api.get(`/api/lectures?batchId=${evening._id}`, { token: w.teacher1.token })));
    const sheet = () => ok(api.get(`/api/lectures/${ahead._id}/attendance`, { token: w.teacher1.token }));
    const onSheet = async () => JSON.stringify(await sheet());
    assert.ok(!(await onSheet()).includes(w.s2.user._id), "removed from the upcoming lecture");
    assert.deepEqual(await ok(assign({ studentIds: [w.s2.user._id], batchId: evening._id })), { added: 1, removed: 0, unchanged: 0, teacherChanged: 0 });
    assert.ok((await onSheet()).includes(w.s2.user._id), "back on the upcoming lecture");
  });
});

describe("a student's courses and batches", () => {
  test("the profile shows courses, batches, teacher, dates and status", async () => {
    const a = await academics(w.s1);
    const row = a.batches.find((b) => b.batchName === "Morning");
    assert.equal(row.status, "active");
    assert.ok(row.teacher);
    assert.equal(row.startDate, "2026-10-01");
    assert.equal(row.endDate, "2026-12-31");
    assert.deepEqual(a.courses.map((c) => c.status).sort(), ["active", "upcoming"]);
  });

  test("a course is assigned once, changed, and removed, with a history", async () => {
    const add = { studentIds: [w.s2.user._id], courseId: excel._id };
    assert.equal((await ok(assign(add))).coursesAdded, 1);
    assert.equal((await ok(assign(add))).coursesAdded, 0, "no duplicate");
    let a = await academics(w.s2);
    assert.equal(a.courses.find((c) => String(c._id) === excel._id).status, "no batch yet");
    const changed = await ok(assign({ studentIds: [w.s2.user._id], courseId: web._id, courseAction: "change", fromCourseId: excel._id }));
    assert.equal(changed.coursesAdded + changed.coursesRemoved, 2);
    a = await academics(w.s2);
    assert.ok(!a.courses.some((c) => String(c._id) === excel._id));
    assert.ok(a.history.some((h) => h.kind === "course_removed" && h.course === excel.title));
    assert.equal((await ok(assign({ studentIds: [w.s2.user._id], courseId: web._id, courseAction: "remove" }))).coursesRemoved, 1);
    assert.equal((await assign({ studentIds: [w.s2.user._id], courseId: w.s1.user._id })).status, 404, "not a course");
  });

  test("a transfer moves the student, keeps their attendance, and both sides agree", async () => {
    const past = await lecture(morning, "2026-10-06", "Lesson 1");
    await ok(api.post(`/api/lectures/${past._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: w.s1.user._id, status: "present" }] } }));
    const other = await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: excel._id, teacherId: w.teacher1.user._id, batchName: "Weekend", startDate: "2026-10-01", endDate: "2026-12-31", status: "active" } }), 201);
    const same = await assign({ studentIds: [w.s1.user._id], batchId: morning._id, batchAction: "transfer", fromBatchId: morning._id });
    assert.equal(same.status, 400);
    const moved = await ok(assign({ studentIds: [w.s1.user._id, w.s2.user._id], batchId: other._id, batchAction: "transfer", fromBatchId: morning._id }));
    assert.deepEqual(moved, { added: 1, removed: 1, unchanged: 1, teacherChanged: 0 }, "s2 was never in Morning, so stays put");
    assert.deepEqual(await members(morning), []);
    assert.deepEqual(await members(other), [w.s1.user._id]);
    const a = await academics(w.s1);
    assert.ok(a.batches.some((b) => b.batchName === "Weekend") && !a.batches.some((b) => b.batchName === "Morning"));
    assert.deepEqual(a.history.filter((h) => ["Morning", "Weekend"].includes(h.batch)).map((h) => `${h.kind}:${h.batch}`).sort(),
      ["batch_added:Morning", "batch_added:Weekend", "batch_removed:Morning"]);
    const sheet = JSON.stringify(await ok(api.get(`/api/lectures/${past._id}/attendance`, { token: w.teacher1.token })));
    assert.ok(sheet.includes(w.s1.user._id), "the past lecture still has their attendance");
    const progress = await ok(api.get(`/api/progress/students/${w.s1.user._id}`, { token: w.adminA }));
    assert.ok(JSON.stringify(progress).includes("Lesson 1"), "and their record still shows it");
  });

  test("removing a batch never removes the student; changing the batch's list updates the profile", async () => {
    await ok(assign({ studentIds: [w.s1.user._id], batchId: evening._id, batchAction: "remove" }));
    assert.ok(!(await academics(w.s1)).batches.some((b) => b.batchName === "Evening"));
    assert.equal((await ok(api.get(`/api/members/${w.s1.user._id}/profile`, { token: w.adminA }))).member.isActive, true);
    await ok(api.put(`/api/batches/${evening._id}`, { token: w.adminA, body: { students: [w.s1.user._id, w.s2.user._id] } }));
    assert.ok((await academics(w.s1)).batches.some((b) => b.batchName === "Evening"));
  });

  test("only people allowed to assign can change it", async () => {
    assert.equal((await assign({ studentIds: [w.s2.user._id], courseId: excel._id }, w.s1.token)).status, 403);
    assert.equal((await assign({ studentIds: [w.s1.user._id], courseId: excel._id }, w.adminB)).status, 404);
  });
});
