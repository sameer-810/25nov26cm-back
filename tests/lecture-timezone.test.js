const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");
const { todayInZone, addDays } = require("../utils/dates");

// Kiritimati is UTC+14 and Pago Pago UTC-11, so at any moment their dates differ.
const AHEAD = "Pacific/Kiritimati";
const BEHIND = "Pacific/Pago_Pago";

let server;
let api;
let w;
let batch;
let student;
let slot = 8;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

const setZone = (timezone) => ok(api.put("/api/policy/org-settings", { token: w.adminA, body: { timezone } }));
const lectureOn = (date) => {
  slot += 1;
  return ok(api.post("/api/lectures", { token: w.teacher1.token, body: {
    batchId: batch._id, title: `Lecture ${slot}`, date, startTime: `${String(slot).padStart(2, "0")}:00`, endTime: `${String(slot).padStart(2, "0")}:30`,
  } }), 201);
};
const mark = (lecture, status) => api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: student.user._id, status }] } });

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  student = await createUser(api, w.adminA, { username: `tz${w.tag}`, firstName: "Zone", lastName: "Student", role: "student" }, { tools: false });
  const course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "Time zones" } }), 201);
  batch = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: w.teacher1.user._id, batchName: `Zones ${w.tag}`, startDate: "2026-01-01", endDate: "2027-12-31",
    students: [student.user._id], status: "active",
  } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

describe("same-day lecture attendance follows the organization's time zone", () => {
  test("the time zone can be set before any attendance session exists, and new sessions copy it", async () => {
    await setZone(AHEAD);
    assert.equal((await ok(api.get("/api/policy/org-settings", { token: w.adminA }))).timezone, AHEAD);
    const policy = await ok(api.post("/api/policy", { token: w.adminA, body: { name: "Morning" } }), 201);
    assert.equal(policy.timezone, AHEAD);
  });

  test("ahead of UTC: a lecture dated today there can be marked the same day", async () => {
    await setZone(AHEAD);
    const today = todayInZone(AHEAD);
    const lecture = await lectureOn(today);
    const sheet = await ok(api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token }));
    assert.equal(sheet.today, today, "the dialog is told the organization's date");
    await ok(mark(lecture, "present"));
  });

  test("behind UTC: the same date is still tomorrow, so marking is refused until it arrives", async () => {
    await setZone(BEHIND);
    const today = todayInZone(BEHIND);
    const tomorrow = todayInZone(AHEAD);
    assert.ok(tomorrow > today);
    const early = await lectureOn(tomorrow);
    assert.equal((await ok(api.get(`/api/lectures/${early._id}/attendance`, { token: w.teacher1.token }))).today, today);
    const res = await mark(early, "present");
    assert.equal(res.status, 400);
    assert.match(res.body.message, /on or after the lecture date/);

    const sameDay = await lectureOn(today);
    await ok(mark(sameDay, "absent"));
    const future = await api.post(`/api/lectures/${sameDay._id}/makeup`, { token: w.teacher1.token, body: { studentId: student.user._id, date: addDays(today, 1) } });
    assert.equal(future.status, 400, "a make-up can't be dated after the organization's today");
    await ok(api.post(`/api/lectures/${sameDay._id}/makeup`, { token: w.teacher1.token, body: { studentId: student.user._id, date: today } }), 201);
  });

  test("switching the zone back opens the early lecture without any other change", async () => {
    const lectures = await ok(api.get(`/api/lectures?batchId=${batch._id}`, { token: w.teacher1.token }));
    const early = lectures.find((l) => l.date === todayInZone(AHEAD) && l.status !== "completed");
    await setZone(AHEAD);
    await ok(mark(early, "present"));
  });
});
