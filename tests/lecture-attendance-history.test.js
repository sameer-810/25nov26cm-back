const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let Attendance;
let LectureAttendance;
let s1; // in both batches
let s2; // batch one only
let one; // teacher1's batch
let two; // teacher2's batch
const L = {};

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const lecture = (token, batch, title, date, startTime, topicId) => ok(api.post("/api/lectures", { token, body: { batchId: batch._id, title, date, startTime, endTime: `${String(Number(startTime.slice(0, 2)) + 1).padStart(2, "0")}:00`, ...(topicId ? { topicId } : {}) } }), 201);
const mark = (token, lec, records) => ok(api.post(`/api/lectures/${lec._id}/attendance`, { token, body: { records } }));
const history = (token, student, query = "") => ok(api.get(`/api/progress/students/${student.user._id}/lecture-attendance${query}`, { token }));
const daily = (student, date, status, source = "manual") => Attendance.create({ userId: student.user._id, organizationId: w.A.organization._id, date, status, source, checkInTime: status === "absent" ? "" : "09:30" });

before(async () => {
  server = await startServer({ PUSH_DISABLED: "true" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  Attendance = require("../models/Attendance");
  LectureAttendance = require("../models/LectureAttendance");
  s1 = await createUser(api, w.adminA, { username: `lah1${w.tag}`, firstName: "Huzaifa", lastName: "Ansari", role: "student" }, { tools: false });
  s2 = await createUser(api, w.adminA, { username: `lah2${w.tag}`, firstName: "Kaif", lastName: "Shaikh", role: "student" }, { tools: false });
  const course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Advanced Excel ${w.tag}` } }), 201);
  const web = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Web ${w.tag}` } }), 201);
  const intro = await ok(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.adminA, body: { title: "VLOOKUP" } }), 201);
  const pivots = await ok(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.adminA, body: { title: "Pivot tables" } }), 201);
  one = await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: course._id, teacherId: w.teacher1.user._id, batchName: `Morning ${w.tag}`, startDate: "2026-10-01", endDate: "2026-12-31", students: [s1.user._id, s2.user._id], status: "active" } }), 201);
  two = await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: web._id, teacherId: w.teacher2.user._id, batchName: `Evening ${w.tag}`, startDate: "2026-10-01", endDate: "2026-12-31", students: [s1.user._id], status: "active" } }), 201);

  // Daily attendance, as check-ins (biometric and app) and staff marking would leave it.
  await daily(s1, "2026-10-06", "present", "biometric");
  await daily(s1, "2026-10-07", "absent");
  await daily(s1, "2026-10-09", "pending", "app");
  await daily(s1, "2026-10-12", "present", "app"); // no lecture that day

  const t1 = w.teacher1.token;
  L.morning = await lecture(t1, one, "Lookups", "2026-10-06", "10:00", intro._id);
  L.afternoon = await lecture(t1, one, "Pivots", "2026-10-06", "14:00", pivots._id);
  L.absentDay = await lecture(t1, one, "Charts", "2026-10-07", "10:00");
  L.undecided = await lecture(t1, one, "Macros", "2026-10-08", "10:00");
  L.evening = await lecture(w.teacher2.token, two, "HTML basics", "2026-10-09", "18:00");
  L.cancelled = await lecture(t1, one, "Cancelled one", "2026-10-10", "10:00");
  L.future = await lecture(t1, one, "Next year", "2099-01-05", "10:00");
  await ok(api.put(`/api/lectures/${L.cancelled._id}`, { token: t1, body: { status: "cancelled" } }));

  await mark(t1, L.morning, [{ studentId: s1.user._id, status: "present" }, { studentId: s2.user._id, status: "present" }]);
  await mark(t1, L.afternoon, [{ studentId: s1.user._id, status: "present" }, { studentId: s2.user._id, status: "absent" }]);
  await mark(t1, L.afternoon, [{ studentId: s1.user._id, status: "rejected" }]); // check-in denied after all
  await mark(t1, L.absentDay, [{ studentId: s1.user._id, status: "present" }]);
  await mark(w.teacher2.token, L.evening, [{ studentId: s1.user._id, status: "present" }]);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

const byLecture = (rows, lec) => rows.find((r) => String(r.lectureId) === String(lec._id));

describe("lecture attendance history reconciled with daily attendance", () => {
  test("summary counts come from the records", async () => {
    const h = await history(w.adminA, s1, "?limit=100");
    assert.deepEqual(h.summary, { daysPresent: 2, daysAbsent: 1, daysPending: 1, lecturesConducted: 5, lecturesAttended: 1, lecturesMissed: 1, pending: 2, review: 1 });
    assert.equal(h.total, 5, "cancelled and future lectures are not counted");
    assert.ok(!byLecture(h.rows, L.cancelled) && !byLecture(h.rows, L.future));
  });

  test("each rule of the reconciliation", async () => {
    const { rows } = await history(w.adminA, s1, "?limit=100");
    assert.equal(byLecture(rows, L.morning).status, "attended", "daily present + lecture present");
    assert.equal(byLecture(rows, L.morning).dailyStatus, "present");
    assert.equal(byLecture(rows, L.absentDay).status, "review", "daily absent + lecture present is flagged, not counted");
    assert.equal(byLecture(rows, L.undecided).status, "pending", "no lecture record yet");
    assert.equal(byLecture(rows, L.evening).status, "pending", "daily check-in still awaiting approval");
    const rejected = byLecture(rows, L.afternoon);
    assert.equal(rejected.status, "rejected");
    assert.deepEqual({ from: rejected.lastChange.from, to: rejected.lastChange.to }, { from: "present", to: "rejected" }, "the rejection stays in history");
  });

  test("daily present + lecture absent: the day stays present, the lecture stays missed", async () => {
    const h = await history(w.adminA, s2, "?limit=100");
    const row = byLecture(h.rows, L.afternoon);
    assert.equal(row.status, "absent");
    assert.equal(byLecture(h.rows, L.morning).status, "attended", "no daily record: the teacher's present stands");
    assert.equal(h.summary.lecturesAttended, 1);
    assert.equal(h.summary.lecturesMissed, 1);
  });

  test("two lectures on one day are separate rows with their own topic, batch, course and teacher", async () => {
    const { rows } = await history(w.adminA, s1, "?from=2026-10-06&to=2026-10-06");
    assert.equal(rows.length, 2);
    const [afternoon, morning] = rows; // newest first
    assert.equal(morning.lecture, "Lookups");
    assert.deepEqual(morning.topics.map((t) => t.title), ["VLOOKUP"]);
    assert.deepEqual(afternoon.topics.map((t) => t.title), ["Pivot tables"]);
    assert.equal(morning.batch, `Morning ${w.tag}`);
    assert.match(morning.course, /^Advanced Excel/);
    assert.equal(morning.teacher, "Tea One");
  });

  test("a student in two batches: filter by batch, course and status, and page through", async () => {
    const evening = await history(w.adminA, s1, `?batchId=${two._id}`);
    assert.deepEqual(evening.rows.map((r) => r.lecture), ["HTML basics"]);
    assert.equal(evening.rows[0].teacher, "Tea Two");
    const byCourse = await history(w.adminA, s1, `?courseId=${one.courseId}`);
    assert.equal(byCourse.total, 4);
    assert.equal(byCourse.filters.batches.length, 2, "filter options list every batch of the student");
    const review = await history(w.adminA, s1, "?status=review");
    assert.deepEqual(review.rows.map((r) => r.lecture), ["Charts"]);
    const paged = await history(w.adminA, s1, "?limit=2&page=3");
    assert.equal(paged.pages, 3);
    assert.equal(paged.rows.length, 1);
    assert.equal((await api.get(`/api/progress/students/${s1.user._id}/lecture-attendance?status=nope`, { token: w.adminA })).status, 400);
  });

  test("teachers see only students of their batches; students only themselves", async () => {
    assert.equal((await history(w.teacher2.token, s1)).total, 5, "teacher two teaches one of s1's batches");
    assert.equal((await api.get(`/api/progress/students/${s2.user._id}/lecture-attendance`, { token: w.teacher2.token })).status, 404);
    assert.equal((await api.get(`/api/progress/students/${s1.user._id}/lecture-attendance`, { token: w.s2.token })).status, 403);
    const own = await ok(api.get("/api/progress/me/lecture-attendance", { token: w.s2.token }));
    assert.equal(own.total, 0);
  });

  test("lecture marking never changes daily attendance, and the history writes nothing", async () => {
    const before = await Attendance.find({ userId: s1.user._id }).sort({ date: 1 }).select("date status").lean();
    const lectureCount = await LectureAttendance.countDocuments({ studentId: s1.user._id });
    await mark(w.teacher1.token, L.absentDay, [{ studentId: s1.user._id, status: "absent" }]);
    await history(w.adminA, s1);
    const after = await Attendance.find({ userId: s1.user._id }).sort({ date: 1 }).select("date status").lean();
    assert.deepEqual(after.map((a) => [a.date, a.status]), before.map((a) => [a.date, a.status]));
    assert.equal(await LectureAttendance.countDocuments({ studentId: s1.user._id }), lectureCount, "a correction edits the one record, no duplicate");
    await mark(w.teacher1.token, L.absentDay, [{ studentId: s1.user._id, status: "present" }]);
  });
});
