const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

// Payment status in the student import, the day-wise syllabus, a batch's syllabus summary,
// the repeated-topic guard on lectures, and what a student's progress shows from them.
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

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "Cyber Security", duration: "3 months" } }), 201);
  batch = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: w.teacher1.user._id, batchName: "CS 01", startDate: "2026-11-01", endDate: "2027-01-31", students: [w.s1.user._id, w.s2.user._id],
  } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

test("a Payment status that disagrees with the amounts or due date is imported as written and flagged", async () => {
  const row = (name, phone, fields) => ({ name, phone, totalFees: "10000", ...fields });
  const rows = [
    row("Paid Ok", "9100000001", { received: "10000", paymentStatus: "Paid" }),
    row("Partial Ok", "9100000002", { received: "4000", joiningDate: "2026-01-05", paymentStatus: "partial" }),
    row("Unpaid Ok", "9100000003", { received: "", paymentStatus: "Unpaid" }),
    row("Overdue Ok", "9100000004", { received: "2000", joiningDate: "2026-01-05", paymentStatus: "Overdue" }),
    row("Paid Wrong", "9100000005", { received: "9000", paymentStatus: "Paid" }),
    row("Unpaid Wrong", "9100000006", { received: "100", paymentStatus: "Unpaid" }),
    row("Overdue Not Due", "9100000007", { received: "0", dueDate: "2099-01-01", paymentStatus: "Overdue" }),
    row("Partial Past Due", "9100000008", { received: "100", dueDate: "2026-02-01", paymentStatus: "Partial" }),
    row("Odd Word", "9100000009", { received: "100", paymentStatus: "Half" }),
  ];
  const preview = await ok(api.post("/api/users/import-students", { token: w.adminA, body: { rows, dryRun: true } }));
  assert.equal(preview.valid, 9, JSON.stringify(preview.failed));
  assert.deepEqual(preview.failed, [], "a status problem never blocks the student");
  // This sheet has no password column, so every row also says to reset the password; that's not checked here.
  const flagged = Object.fromEntries(preview.warnings.map((x) => [x.row, x.messages.filter((m) => !/No password/.test(m)).join(" ")]).filter(([, m]) => m));
  assert.deepEqual(Object.keys(flagged).map(Number), [6, 7, 8, 9, 10]);
  assert.match(flagged[6], /Status "Paid" but 1000\.00 is still due/);
  assert.match(flagged[7], /Status "Unpaid" but 100\.00 was received/);
  assert.match(flagged[8], /due on 2099-01-01, not before today/);
  assert.match(flagged[9], /due on 2026-02-01, so it shows as Overdue/);
  assert.match(flagged[10], /"Half" isn't one the app knows/);

  await ok(api.post("/api/users/import-students", { token: w.adminA, body: { rows: rows.slice(0, 4) } }), 201);
  const users = (await api.get("/api/users", { token: w.adminA })).body;
  const statusOf = async (phone) => {
    const id = users.find((u) => u.phone === phone)._id;
    return (await ok(api.get(`/api/fees/students/${id}`, { token: w.adminA }))).summary.status;
  };
  assert.equal(await statusOf("9100000001"), "paid");
  assert.equal(await statusOf("9100000002"), "partial", "a Partial row isn't shown as overdue on import");
  assert.equal(await statusOf("9100000003"), "pending");
  assert.equal(await statusOf("9100000004"), "overdue");
});

test("topics keep a day, description, objectives and assignment, from one by one and bulk", async () => {
  const base = `/api/progress/courses/${course._id}/topics`;
  const t1 = await ok(api.post(base, { token: w.adminA, body: { subject: "Basics", title: "What is security?", day: 1, description: "CIA triad", objectives: "Name the three goals", assignment: "Write one example of each" } }), 201);
  assert.equal(t1.day, 1);
  assert.equal(t1.objectives, "Name the three goals");
  assert.equal((await api.post(base, { token: w.adminA, body: { title: "Bad day", day: 0 } })).status, 400);

  const bulk = await ok(api.post(`${base}/bulk`, { token: w.adminA, body: { topics: [
    { subject: "Basics", title: "Threats", day: 1 }, { subject: "Networks", title: "Ports", day: 2 }, { subject: "Networks", title: "Firewalls", day: "x" },
  ] } }), 201);
  assert.equal(bulk.added, 2);
  assert.match(bulk.skipped[0].reason, /Day must be/);

  const edited = await ok(api.put(`/api/progress/topics/${t1._id}`, { token: w.adminA, body: { day: 3, assignment: "" } }));
  assert.equal(edited.day, 3);
  assert.equal(edited.assignment, "");
  assert.equal(edited.description, "CIA triad", "fields not sent stay as they were");
  await ok(api.put(`/api/progress/topics/${t1._id}`, { token: w.adminA, body: { day: 1 } }));

  const listed = (await ok(api.get("/api/batches", { token: w.adminA }))).find((b) => b._id === batch._id);
  assert.deepEqual(listed.syllabus, { topics: 3, days: 2 });
});

test("the same topic twice for a batch on one day needs Teach again, and progress shows days and fee status", async () => {
  const topics = await ok(api.get(`/api/progress/courses/${course._id}/topics`, { token: w.teacher1.token }));
  const day1 = topics.filter((t) => t.day === 1).map((t) => t._id);
  const lecture = (startTime, endTime, extra = {}) => api.post("/api/lectures", { token: w.teacher1.token, body: {
    batchId: batch._id, title: "Day 1", date: "2026-11-10", startTime, endTime, topicIds: day1, ...extra,
  } });
  const first = await ok(lecture("10:00", "11:00"), 201);
  const repeat = await lecture("12:00", "13:00");
  assert.equal(repeat.status, 409);
  assert.match(repeat.body.message, /Teach again/);
  await ok(lecture("12:00", "13:00", { allowRepeatTopic: true }), 201);
  await ok(api.post("/api/lectures", { token: w.teacher1.token, body: { batchId: batch._id, title: "Next day", date: "2026-11-11", startTime: "10:00", endTime: "11:00", topicIds: day1 } }), 201);

  // Only the students the teacher marks: s1 present, s2 absent.
  await ok(api.post(`/api/lectures/${first._id}/attendance`, { token: w.teacher1.token, body: { records: [
    { studentId: w.s1.user._id, status: "present" }, { studentId: w.s2.user._id, status: "absent" },
  ] } }));
  const p1 = await ok(api.get(`/api/progress/students/${w.s1.user._id}`, { token: w.adminA }));
  const mine = p1.courses.find((c) => String(c.batchId) === batch._id);
  assert.equal(mine.syllabusTopics, 3);
  assert.equal(mine.syllabusDays, 2);
  assert.ok(mine.teacher);
  assert.equal(mine.completed, 2);
  assert.ok(p1.topics.every((t) => t.day === 1));
  assert.equal(p1.fees.status, "none");
  const p2 = await ok(api.get(`/api/progress/students/${w.s2.user._id}`, { token: w.adminA }));
  assert.equal(p2.courses.find((c) => String(c.batchId) === batch._id).completed, 0, "an absent student completes nothing");
});
