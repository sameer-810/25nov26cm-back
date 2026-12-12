// Who may change which records in Attendance, CRM, Academy and Tickets: an admin anything in the
// organization; everyone else what they created or are assigned to, nothing else, and nothing
// in another organization.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let Attendance;
let Ticket;
let TicketEvent;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  Attendance = require("../models/Attendance");
  Ticket = require("../models/Ticket");
  TicketEvent = require("../models/TicketEvent");
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

async function ok(promise, status = 200) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
}
const status = async (promise) => (await promise).status;

describe("attendance", () => {
  test("only an admin of the organization deletes an attendance record, and the person can be marked again", async () => {
    await ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: w.s1.user._id, status: "present" } }), 201);
    const record = await Attendance.findOne({ userId: w.s1.user._id }).lean();
    const url = `/api/attendance/${record._id}`;
    assert.equal(await status(api.del(url, { token: w.teacher1.token })), 403);
    assert.equal(await status(api.del(url, { token: w.s1.token })), 403, "nobody deletes their own attendance");
    assert.equal(await status(api.del(url, { token: w.adminB })), 404, "another organization's admin can't reach it");
    await ok(api.del(url, { token: w.adminA }));
    assert.equal(await Attendance.countDocuments({ _id: record._id }), 0);
    await ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: w.s1.user._id, status: "present" } }), 201);
  });
});

describe("leave requests", () => {
  test("an admin edits and deletes anyone's request; the person only edits their own pending one, their manager neither", async () => {
    const leave = await ok(api.post("/api/leaves", { token: w.e1.token, body: { leaveType: "casual", startDate: "2099-02-02", endDate: "2099-02-03", reason: "Family" } }), 201);
    const url = `/api/leaves/${leave._id}`;
    const edit = { leaveType: "sick", startDate: "2099-02-02", endDate: "2099-02-05", reason: "Fever" };
    // Edit Own Pending Requests: the person may change their own request while it is pending.
    assert.equal(await status(api.put(url, { token: w.e1.token, body: { ...edit, reason: "Fever (own edit)" } })), 200);
    assert.equal(await status(api.put(url, { token: w.manager.token, body: edit })), 403, "deciding is not managing");
    assert.equal(await status(api.del(url, { token: w.e1.token })), 403, "no new delete powers for the person");
    assert.equal(await status(api.put(url, { token: w.adminA, body: edit })), 404);

    const edited = await ok(api.put(url, { token: w.adminC, body: edit }));
    assert.equal(edited.leaveType, "sick");
    assert.equal(edited.days, 4);
    assert.equal(edited.status, "pending", "editing never changes the decision");
    assert.equal(await status(api.put(url, { token: w.adminC, body: { ...edit, endDate: "2099-01-01" } })), 400);

    const other = await ok(api.post("/api/leaves", { token: w.e1.token, body: { leaveType: "casual", startDate: "2099-03-01", endDate: "2099-03-01", reason: "Errand" } }), 201);
    assert.equal(await status(api.put(`/api/leaves/${other._id}`, { token: w.adminC, body: { ...edit, reason: "Clash" } })), 409);

    await ok(api.del(url, { token: w.adminC }));
    const mine = await ok(api.get("/api/leaves/my", { token: w.e1.token }));
    assert.ok(!mine.some((l) => l._id === leave._id));
  });
});

describe("tickets", () => {
  test("an admin deletes a ticket permanently with its conversation; nobody else can", async () => {
    const ticket = await ok(api.post("/api/tickets", { token: w.e1.token, body: { subject: "Delete me", description: "Test" } }), 201);
    const linked = await ok(api.post("/api/tickets", { token: w.e2.token, body: { subject: "Stays", description: "Test" } }), 201);
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminC, body: { body: "Looking" } }), 201);
    await ok(api.post(`/api/tickets/${ticket._id}/related`, { token: w.adminC, body: { ticketId: linked._id } }), 201);

    const url = `/api/tickets/${ticket._id}`;
    assert.equal(await status(api.del(url, { token: w.e1.token })), 403, "the requester can't delete it");
    assert.equal(await status(api.del(url, { token: w.adminA })), 404, "another organization can't reach it");
    await ok(api.del(url, { token: w.adminC }));

    assert.equal(await Ticket.countDocuments({ _id: ticket._id }), 0);
    assert.equal(await TicketEvent.countDocuments({ ticketId: ticket._id }), 0);
    assert.deepEqual((await Ticket.findById(linked._id).lean()).relatedIds, []);
    assert.equal(await status(api.get(url, { token: w.adminC })), 404);
    assert.equal(await status(api.get(`/api/tickets/${linked._id}`, { token: w.e2.token })), 200);
  });
});

describe("academy", () => {
  let course;

  test("a teacher changes only courses they created or teach; an admin any", async () => {
    course = await ok(api.post("/api/courses", { token: w.teacher1.token, body: { title: "Chemistry" } }), 201);
    const url = `/api/courses/${course._id}`;
    assert.equal(await status(api.put(url, { token: w.teacher2.token, body: { title: "Taken over" } })), 403);
    assert.equal(await status(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.teacher2.token, body: { title: "Atoms" } })), 403);
    await ok(api.put(url, { token: w.teacher1.token, body: { description: "Basics" } }));
    const topic = await ok(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.teacher1.token, body: { title: "Atoms" } }), 201);
    assert.equal(await status(api.put(`/api/progress/topics/${topic._id}`, { token: w.teacher2.token, body: { title: "Changed" } })), 403);
    assert.equal(await status(api.del(`/api/progress/topics/${topic._id}`, { token: w.teacher2.token })), 403);
    await ok(api.put(url, { token: w.adminA, body: { title: "Chemistry I" } }));

    // Teaching one of its batches counts as being assigned to the course.
    await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: course._id, teacherId: w.teacher2.user._id, batchName: "Chem B", startDate: "2026-01-01", endDate: "2099-12-31" } }), 201);
    await ok(api.put(url, { token: w.teacher2.token, body: { duration: "6 months" } }));
    await ok(api.put(`/api/progress/topics/${topic._id}`, { token: w.teacher2.token, body: { title: "Atoms and molecules" } }));
    assert.equal(await status(api.put(url, { token: w.adminB, body: { title: "Other org" } })), 404);
  });

  test("a manager sees and edits only the applications they made or from their own leads", async () => {
    const m1 = await createUser(api, w.adminA, { username: `ma1${w.tag}`, firstName: "Man", lastName: "One", role: "manager" });
    const m2 = await createUser(api, w.adminA, { username: `ma2${w.tag}`, firstName: "Man", lastName: "Two", role: "manager" });
    const batch = await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: course._id, teacherId: w.teacher1.user._id, batchName: "Chem A", startDate: "2026-01-01", endDate: "2099-12-31" } }), 201);
    const apply = (token, n) => api.post("/api/admissions", { token, body: { firstName: "App", lastName: `L${n}`, email: `app${n}${w.tag}@example.test`, parentPhone: "9111111111", education: "Grade 12", courseId: course._id, batchId: batch._id } });
    const mine = await ok(apply(m1.token, 1), 201);
    const byAdmin = await ok(apply(w.adminA, 2), 201);

    const listed = (token) => api.get("/api/admissions", { token }).then((r) => r.body.admissions.map((a) => a._id));
    assert.deepEqual(await listed(m1.token), [mine._id]);
    assert.deepEqual(await listed(m2.token), []);
    assert.ok((await listed(w.adminA)).includes(mine._id) && (await listed(w.adminA)).includes(byAdmin._id));
    assert.equal(await status(api.get(`/api/admissions/${mine._id}`, { token: m2.token })), 404);
    const edit = (notes) => ({ firstName: "App", lastName: "L1", email: `app1${w.tag}@example.test`, parentPhone: "9111111111", education: "Grade 12", courseId: course._id, batchId: batch._id, notes });
    assert.equal(await status(api.put(`/api/admissions/${mine._id}`, { token: m2.token, body: edit("x") })), 404);
    assert.equal(await status(api.put(`/api/admissions/${byAdmin._id}`, { token: m1.token, body: edit("x") })), 404);
    await ok(api.put(`/api/admissions/${mine._id}`, { token: m1.token, body: edit("Called parent") }));
    await ok(api.put(`/api/admissions/${mine._id}`, { token: w.adminA, body: edit("Checked") }));
  });
});

describe("time entries", () => {
  test("a manager deletes only their own team's entries; an admin anyone's", async () => {
    // e2 reports to another manager, so is not on w.manager's team.
    const other = await createUser(api, w.adminC, { username: `mc2${w.tag}`, firstName: "Other", lastName: "Manager", role: "manager" });
    await ok(api.put(`/api/users/${w.e2.user._id}`, { token: w.adminC, body: { managerId: other.user._id } }));
    const today = new Date().toISOString().slice(0, 10);
    const entry = await ok(api.post("/api/timetracking", { token: w.e2.token, body: { date: today, startTime: "01:00", endTime: "01:30", taskName: "Filing" } }), 201);
    assert.equal(await status(api.del(`/api/timetracking/${entry._id}`, { token: w.manager.token })), 403, "e2 is not on this manager's team");
    assert.equal(await status(api.del(`/api/timetracking/${entry._id}`, { token: w.adminA })), 403);
    await ok(api.del(`/api/timetracking/${entry._id}`, { token: w.adminC }));
  });
});
