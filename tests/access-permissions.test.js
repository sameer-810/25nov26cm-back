// What the permission switches open for managers, members and teachers: managing batches,
// marking students' attendance, and the limited view of fees.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let manager;
let member;
let course;
let batch1; // teacher1's, s1 in it
let batch2; // teacher2's, s2 in it

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const status = async (promise) => (await promise).status;
const grant = (person, permissions) => ok(api.put(`/api/tool-access/permissions/${person.user._id}`, { token: w.adminA, body: { permissions } }));
const newBatch = (token, body = {}) => api.post("/api/batches", { token, body: { courseId: course._id, teacherId: w.teacher1.user._id, batchName: "Made by staff", startDate: "2027-01-05", endDate: "2027-04-05", ...body } });
const mark = (token, student, extra = {}) => api.post("/api/attendance/mark-for-user", { token, body: { userId: student.user._id, status: "present", ...extra } });
const today = new Date().toISOString().slice(0, 10);

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  manager = await createUser(api, w.adminA, { username: `mgr${w.tag}`, firstName: "Mana", lastName: "Ger", role: "manager" });
  member = await createUser(api, w.adminA, { username: `mem${w.tag}`, firstName: "Mem", lastName: "Ber", role: "member" }, { tools: false });
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Perms ${w.tag}` } }), 201);
  batch1 = await ok(newBatch(w.adminA, { batchName: "P One", students: [w.s1.user._id] }), 201);
  batch2 = await ok(newBatch(w.adminA, { batchName: "P Two", teacherId: w.teacher2.user._id, students: [w.s2.user._id] }), 201);
});

after(async () => {
  if (server) await server.stop();
});

describe("managing batches", () => {
  test("without Manage Batches a manager and a member can't create one; a student never can", async () => {
    await grant(member, { batches: true });
    assert.equal(await status(newBatch(manager.token)), 403);
    assert.equal(await status(newBatch(member.token)), 403);
    assert.equal(await status(newBatch(w.s1.token)), 403);
    assert.equal(await status(api.del(`/api/batches/${batch1._id}`, { token: w.teacher1.token })), 403);
  });

  test("with it a manager and a member create, edit, reassign, fill and archive any batch", async () => {
    await grant(manager, { manageBatches: true });
    await grant(member, { manageBatches: true });
    for (const person of [manager, member]) {
      const made = await ok(newBatch(person.token, { batchName: `By ${person.user.role}`, students: [w.s1.user._id] }), 201);
      assert.equal(made.teacherId, w.teacher1.user._id, "the teacher they chose, not themselves");
      const listed = await ok(api.get("/api/batches", { token: person.token }));
      assert.ok(listed.some((b) => b._id === made._id) && listed.some((b) => b._id === batch2._id), "sees every batch");
      const people = await ok(api.get("/api/batches/people", { token: person.token }));
      assert.ok(people.teachers.length >= 2 && people.students.length >= 2);
      const edited = await ok(api.put(`/api/batches/${made._id}`, { token: person.token, body: {
        batchName: "Renamed", status: "active", schedule: "Mon 10:00", teacherId: w.teacher2.user._id, students: [w.s1.user._id, w.s2.user._id],
      } }));
      assert.equal(edited.batchName, "Renamed");
      assert.equal(edited.status, "active");
      assert.equal(String(edited.teacherId), w.teacher2.user._id);
      assert.equal(edited.students.length, 2);
      // The teacher it now belongs to sees it; the student's assignment choices include it.
      assert.ok((await ok(api.get("/api/batches", { token: w.teacher2.token }))).some((b) => b._id === made._id));
      assert.ok((await ok(api.get("/api/students/options", { token: w.adminA }))).batches.some((b) => b._id === made._id));
      await ok(api.put(`/api/batches/${made._id}`, { token: person.token, body: { isActive: false } }));
      assert.ok(!(await ok(api.get("/api/batches", { token: person.token }))).some((b) => b._id === made._id), "archived");
    }
  });

  test("managing batches opens no student records, and a teacher still only edits their own", async () => {
    assert.equal(await status(api.get("/api/students", { token: member.token })), 403);
    assert.equal(await status(api.get(`/api/members/${w.s1.user._id}/profile`, { token: member.token })), 403);
    assert.equal(await status(api.put(`/api/batches/${batch2._id}`, { token: w.teacher1.token, body: { batchName: "Not mine" } })), 404);
    await ok(api.put(`/api/batches/${batch1._id}`, { token: w.teacher1.token, body: { schedule: "Tue 09:00" } }));
    const own = await ok(newBatch(w.teacher1.token, { batchName: "Teacher's own", teacherId: w.teacher2.user._id }), 201);
    assert.equal(own.teacherId, w.teacher1.user._id, "a teacher creates batches for themselves");
  });
});

describe("students' attendance", () => {
  test("a teacher marks the students of their batches and nobody else's", async () => {
    await ok(api.put(`/api/batches/${batch1._id}`, { token: w.adminA, body: { students: [w.s1.user._id] } }));
    const list = await ok(api.get("/api/attendance/daily-list?roleFilter=student", { token: w.teacher2.token }));
    assert.deepEqual(list.members.map((m) => m._id), [w.s2.user._id], "s2 is in their batch though not assigned to them");
    assert.deepEqual(list.batches.map((b) => b.batchName), ["P Two"]);
    assert.ok([200, 201].includes(await status(mark(w.teacher2.token, w.s2))));
    assert.equal(await status(mark(w.teacher2.token, w.s1)), 403);
  });

  test("a manager or member marks any student only with Student Attendance, filtered by batch", async () => {
    assert.equal(await status(mark(member.token, w.s1)), 403);
    await grant(manager, { studentAttendance: true });
    await grant(member, { attendance: true, studentAttendance: true });
    for (const person of [manager, member]) {
      const all = await ok(api.get("/api/attendance/daily-list?roleFilter=student", { token: person.token }));
      assert.deepEqual(all.members.map((m) => m._id).sort(), [w.s1.user._id, w.s2.user._id].sort());
      assert.ok(all.batches.length >= 2);
      const one = await ok(api.get(`/api/attendance/daily-list?roleFilter=student&batchId=${batch1._id}`, { token: person.token }));
      assert.deepEqual(one.members.map((m) => m._id), [w.s1.user._id]);
      const byCourse = await ok(api.get(`/api/attendance/daily-list?roleFilter=student&courseId=${course._id}`, { token: person.token }));
      assert.equal(byCourse.members.length, 2);
      assert.ok([200, 201].includes(await status(mark(person.token, w.s1, { batchId: batch1._id }))));
      assert.equal(await status(mark(person.token, w.teacher1)), 403, "students only");
      const records = await ok(api.get(`/api/attendance/org?date=${today}&batchId=${batch1._id}`, { token: person.token }));
      assert.ok(records.length >= 1 && records.every((r) => r.userId._id === w.s1.user._id));
    }
    assert.equal(await status(mark(w.s2.token, w.s1)), 403);
  });

  test("it is the same attendance record whoever marks it, with who changed it kept", async () => {
    const mine = await ok(api.get("/api/attendance/my", { token: w.s1.token }));
    assert.equal(mine.filter((r) => r.date === mine[0].date).length, 1, "one record for the day, not one per marker");
    const absent = await api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: w.s1.user._id, status: "late", batchId: batch1._id } });
    assert.equal(absent.status, 200, JSON.stringify(absent.body));
    const trail = await ok(api.get(`/api/attendance/history?userId=${w.s1.user._id}`, { token: w.adminA }));
    assert.ok(trail.length >= 2, "each mark and change is kept");
    assert.ok(trail.every((h) => h.by && h.date && h.editedAt));
    assert.ok(trail.some((h) => h.batch === "P One"));
    assert.equal(await status(api.get(`/api/attendance/history?userId=${w.s1.user._id}`, { token: w.teacher2.token })), 403);
  });
});

describe("fees are a limited view for everyone but the admin", () => {
  let invoice;
  let payment;
  const TOTALS = ["collectedMinor", "billedMinor", "outstandingMinor", "badDebtMinor", "overdueMinor"];

  before(async () => {
    invoice = await ok(api.post("/api/fees/invoices", { token: w.adminA, body: { studentId: w.s1.user._id, title: "Term fee", amountMinor: 100000, dueDate: "2099-06-01" } }), 201);
    payment = await ok(api.post(`/api/fees/invoices/${invoice._id}/payments`, { token: w.adminA, body: { amountMinor: 40000, date: today, method: "cash", reference: "R1" } }), 201);
  });

  test("the admin sees the report and its export", async () => {
    const report = await ok(api.get("/api/fees/report", { token: w.adminA }));
    assert.equal(report.collectedMinor, 40000);
    assert.equal(await status(api.get("/api/fees/report/export", { token: w.adminA })), 200);
  });

  test("a manager, member or teacher has no fees at all until given the switch", async () => {
    await grant(manager, { fees: false });
    for (const person of [manager, member, w.teacher1]) {
      for (const path of ["/api/fees/invoices", `/api/fees/students/${w.s1.user._id}`, "/api/fees/report", "/api/fees/report/export"]) {
        assert.equal(await status(api.get(path, { token: person.token })), 403, `${person.user.role} ${path}`);
      }
    }
  });

  test("with it they see each student's fees, never the organization's totals, reports or exports", async () => {
    for (const person of [manager, member, w.teacher1]) {
      await grant(person, { fees: true, feeHistory: false });
      const list = await ok(api.get("/api/fees/invoices", { token: person.token }));
      const row = list.invoices.find((i) => i._id === invoice._id);
      assert.equal(row.studentName, "Stu One");
      assert.equal(row.amountMinor, 100000);
      assert.equal(row.paidMinor, 40000);
      assert.equal(row.balanceMinor, 60000);
      assert.ok(row.status);
      assert.ok(!TOTALS.some((key) => key in list), "no totals on the list");
      const account = await ok(api.get(`/api/fees/students/${w.s1.user._id}`, { token: person.token }));
      assert.equal(account.summary.outstandingMinor, 60000);
      assert.deepEqual(account.payments, [], "payment history needs its own switch");
      assert.deepEqual((await ok(api.get(`/api/fees/invoices/${invoice._id}`, { token: person.token }))).payments, []);
      assert.equal(await status(api.get(`/api/fees/payments/${payment._id}`, { token: person.token })), 403);
      assert.equal(await status(api.get("/api/fees/report", { token: person.token })), 403);
      assert.equal(await status(api.get("/api/fees/report/export", { token: person.token })), 403);
      assert.equal(await status(api.post("/api/fees/invoices", { token: person.token, body: { studentId: w.s1.user._id, title: "x", amountMinor: 100, dueDate: "2099-06-01" } })), 403);
      assert.equal(await status(api.post(`/api/fees/invoices/${invoice._id}/payments`, { token: person.token, body: { amountMinor: 100, date: today, method: "cash" } })), 403);
    }
  });

  test("Fee Payment History adds the payments, still without totals; a change applies at once", async () => {
    await grant(member, { feeHistory: true });
    const account = await ok(api.get(`/api/fees/students/${w.s1.user._id}`, { token: member.token }));
    assert.equal(account.payments.length, 1);
    assert.equal(await status(api.get(`/api/fees/payments/${payment._id}`, { token: member.token })), 200);
    assert.equal(await status(api.get("/api/fees/report", { token: member.token })), 403);
    await grant(member, { fees: false });
    assert.equal(await status(api.get("/api/fees/invoices", { token: member.token })), 403, "same token, no sign-out needed");
  });
});
