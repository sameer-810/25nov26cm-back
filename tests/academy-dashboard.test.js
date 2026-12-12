const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let course;
let batch;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

// Today on the organization's clock (UTC unless an admin set a time zone), so the lecture is this week.
const today = new Date().toISOString().slice(0, 10);

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  const students = [];
  for (const letter of ["a", "b", "c", "d"]) {
    students.push(await createUser(api, w.adminA, { username: `ad${letter}${w.tag}`, firstName: "Stu", lastName: letter, role: "student" }, { tools: false }));
  }
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Web Basics ${w.tag}` } }), 201);
  batch = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: w.teacher1.user._id, batchName: `Morning ${w.tag}`, startDate: "2026-10-01", endDate: "2026-12-31",
    students: students.map((s) => s.user._id), status: "active",
  } }), 201);
  const html = await ok(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.teacher1.token, body: { title: "HTML" } }), 201);
  await ok(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.teacher1.token, body: { title: "CSS" } }), 201);
  const lecture = await ok(api.post("/api/lectures", { token: w.teacher1.token, body: {
    batchId: batch._id, title: "HTML", topicId: html._id, date: today, startTime: "09:00", endTime: "10:00",
  } }), 201);
  await ok(api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [
    ...students.slice(0, 3).map((s) => ({ studentId: s.user._id, status: "present" })),
    { studentId: students[3].user._id, status: "absent" },
  ] } }));
});

after(async () => {
  if (server) await server.stop();
});

describe("academy section of the admin dashboard", () => {
  test("batch completion, make-ups owed and this week's lectures come from real progress", async () => {
    const overview = await ok(api.get("/api/dashboard/academy", { token: w.adminA }));
    const row = overview.batches.find((b) => b._id === batch._id);
    assert.ok(row, "the active batch is listed");
    assert.equal(row.students, 4);
    assert.equal(row.portion, 2, "the syllabus is the portion");
    // 3 of 4 students completed 1 of 2 topics: 3 / 8.
    assert.equal(row.progress, 38);
    assert.equal(row.course, course.title);
    assert.ok(overview.activeBatches >= 1);
    assert.ok(overview.studentsEnrolled >= 4);
    assert.ok(overview.pendingRecovery >= 1, "the absent student owes a make-up");
    assert.ok(overview.lecturesThisWeek >= 1);
  });

  test("only academy admins and managers see it", async () => {
    assert.equal((await api.get("/api/dashboard/academy", { token: w.teacher1.token })).status, 403);
    assert.notEqual((await api.get("/api/dashboard/academy", { token: w.adminC })).status, 200, "a company has no academy section");
  });
});

describe("teaching section of the staff dashboard", () => {
  const shift = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  let past;
  let upcoming;

  before(async () => {
    past = await ok(api.post("/api/lectures", { token: w.teacher1.token, body: {
      batchId: batch._id, title: "CSS", date: shift(-2), startTime: "09:00", endTime: "10:00",
    } }), 201);
    const roster = await ok(api.get(`/api/lectures/${past._id}/attendance`, { token: w.teacher1.token }));
    await ok(api.post(`/api/lectures/${past._id}/attendance`, { token: w.teacher1.token, body: { records: [
      { studentId: roster.students[0].student._id, status: "present" },
    ] } }));
    upcoming = await ok(api.post("/api/lectures", { token: w.teacher1.token, body: {
      batchId: batch._id, title: "JS", date: shift(2), startTime: "11:00", endTime: "12:00",
    } }), 201);
  });

  test("a teacher sees today's and coming lectures, lectures still waiting for attendance, and only their own batches", async () => {
    const t = await ok(api.get("/api/dashboard/teaching", { token: w.teacher1.token }));
    assert.ok(t.lecturesToday.some((l) => l.title === "HTML" && l.batch === batch.batchName), "today's lecture");
    assert.ok(t.upcoming.some((l) => l._id === upcoming._id), "the coming lecture");
    const waiting = t.awaitingAttendance.find((l) => l._id === past._id);
    assert.ok(waiting, "the half-marked lecture waits");
    assert.equal(waiting.marked, 1);
    assert.equal(waiting.expected, 4);
    assert.ok(!t.awaitingAttendance.some((l) => l.title === "HTML"), "today's fully marked lecture is not listed");
    assert.equal(t.awaitingAttendanceCount, t.awaitingAttendance.length);
    assert.deepEqual(t.overview.batches.map((b) => b._id), [batch._id], "only the teacher's own batch");
    assert.equal(t.overview.batches[0].progress, 50, "4 of 8: the CSS lecture completed a topic for one more student");
    assert.ok(t.overview.pendingRecovery >= 1, "the absent student's make-up, in this teacher's batch");
  });

  test("another teacher sees none of it; admins get the lectures without the teacher overview", async () => {
    const other = await ok(api.get("/api/dashboard/teaching", { token: w.teacher2.token }));
    assert.equal(other.lecturesToday.length + other.upcoming.length + other.awaitingAttendance.length, 0);
    assert.deepEqual(other.overview.batches, []);
    assert.equal(other.overview.pendingRecovery, 0);
    const admin = await ok(api.get("/api/dashboard/teaching", { token: w.adminA }));
    assert.equal(admin.overview, null);
    assert.ok(admin.awaitingAttendance.some((l) => l._id === past._id));
  });

  test("students, employees and companies are refused", async () => {
    assert.equal((await api.get("/api/dashboard/teaching", { token: w.s1.token })).status, 403);
    assert.equal((await api.get("/api/dashboard/teaching", { token: w.e1.token })).status, 403);
    assert.notEqual((await api.get("/api/dashboard/teaching", { token: w.adminC })).status, 200);
    assert.equal((await api.get("/api/dashboard/teaching")).status, 401);
  });
});

describe("courses from the Syllabus page", () => {
  test("a teacher creates and edits a course and sees it on the Syllabus; only an admin archives it", async () => {
    const made = await ok(api.post("/api/courses", { token: w.teacher1.token, body: { title: `Python ${w.tag}`, duration: "3 months", description: "Basics" } }), 201);
    const edited = await ok(api.put(`/api/courses/${made._id}`, { token: w.teacher1.token, body: { duration: "4 months" } }));
    assert.equal(edited.duration, "4 months");

    const listed = (await ok(api.get("/api/courses/syllabus", { token: w.teacher1.token }))).find((c) => c._id === made._id);
    assert.ok(listed, "the creator sees their new course");
    assert.equal(listed.canEdit, true);
    assert.equal(listed.description, "Basics");

    assert.equal((await api.del(`/api/courses/${made._id}`, { token: w.teacher1.token })).status, 403);
    await ok(api.del(`/api/courses/${made._id}`, { token: w.adminA }));
    assert.ok(!(await ok(api.get("/api/courses/syllabus", { token: w.adminA }))).some((c) => c._id === made._id));
  });
});

describe("a batch's end date comes from its course's duration", () => {
  const newBatch = (courseId, extra = {}) => api.post("/api/batches", { token: w.adminA, body: {
    courseId, teacherId: w.teacher1.user._id, batchName: `Dur ${w.tag} ${Math.random()}`, startDate: "2026-01-01", status: "upcoming", ...extra,
  } });

  test("no end date needed: a 3-month course from 1 Jan ends 31 Mar, and moving the start moves the end", async () => {
    const threeMonths = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Quarter ${w.tag}`, duration: "3 month" } }), 201);
    const made = await ok(newBatch(threeMonths._id), 201);
    assert.equal(made.endDate, "2026-03-31");
    const moved = await ok(api.put(`/api/batches/${made._id}`, { token: w.adminA, body: { startDate: "2026-02-01" } }));
    assert.equal(moved.endDate, "2026-04-30");
  });

  test("a course without a usable duration still needs an end date", async () => {
    const open = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Open ${w.tag}`, duration: "self-paced" } }), 201);
    const refused = await newBatch(open._id);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.message, /duration/);
    const given = await ok(newBatch(open._id, { endDate: "2026-06-30" }), 201);
    assert.equal(given.endDate, "2026-06-30");
  });
});
