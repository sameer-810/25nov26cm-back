// Teacher-wise student visibility in Students and Members, and the Leave Requests and Reimbursement
// permissions in Roles & Responsibilities, with custom roles (Arranger, Staff) on top of base roles.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser, login } = require("./helpers");

let server;
let api;
let w;
const t = {}; // teachers A, B, C
let byName; // username -> student id
let mA; let eA; let eB; let arranger; let staff; let student;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const grant = (person, permissions) => ok(api.put(`/api/tool-access/permissions/${person.user._id}`, { token: w.adminA, body: { permissions } }));
const ids = (list) => list.map((s) => String(s._id)).sort();

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);

  for (const k of ["A", "B", "C"]) t[k] = await createUser(api, w.adminA, { username: `tch${k.toLowerCase()}${w.tag}`, firstName: "Teacher", lastName: k, role: "teacher" });

  // 15 students in one import: A gets 7 directly and 3 through a batch they teach, B gets 5 directly.
  const rows = Array.from({ length: 15 }, (_, i) => ({ row: i + 2, username: `ts${i}${w.tag}`, password: "Student#2026a", name: `Kid ${i}`, email: `ts${i}${w.tag}@example.test` }));
  const imported = await ok(api.post("/api/users/import-students", { token: w.adminA, body: { dryRun: false, fileName: "kids.xlsx", rows } }), 201);
  assert.equal(imported.created, 15);
  const all = await ok(api.get("/api/users?role=student", { token: w.adminA }));
  byName = Object.fromEntries(all.map((u) => [u.username, String(u._id)]));
  const kid = (i) => byName[`ts${i}${w.tag}`];
  for (let i = 0; i < 7; i++) await ok(api.put(`/api/users/${kid(i)}/assign-teacher`, { token: w.adminA, body: { teacherId: t.A.user._id } }));
  for (let i = 10; i < 15; i++) await ok(api.put(`/api/users/${kid(i)}/assign-teacher`, { token: w.adminA, body: { teacherId: t.B.user._id } }));
  const course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Maths ${w.tag}` } }), 201);
  await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: t.A.user._id, batchName: `A batch ${w.tag}`, startDate: "2026-10-01", endDate: "2026-12-31",
    students: [kid(7), kid(8), kid(9)], status: "active",
  } }), 201);

  mA = await createUser(api, w.adminA, { username: `mga${w.tag}`, firstName: "Man", lastName: "Acad", role: "manager" });
  eA = await createUser(api, w.adminA, { username: `ema${w.tag}`, firstName: "Emp", lastName: "Acad", role: "employee" });
  eB = await createUser(api, w.adminA, { username: `emb${w.tag}`, firstName: "Emp", lastName: "Bee", role: "employee" });
  arranger = await createUser(api, w.adminA, { username: `arr${w.tag}`, firstName: "Arr", lastName: "Anger", role: "employee" });
  staff = await createUser(api, w.adminA, { username: `stf${w.tag}`, firstName: "Sta", lastName: "Ff", role: "member" }, { tools: false });
  student = { user: { _id: kid(8) }, token: (await login(api, `ts8${w.tag}`, "Student#2026a")).token };
});

after(async () => {
  if (server) await server.stop();
});

describe("teacher-wise student visibility", () => {
  const studentsPage = (token, q = "") => ok(api.get(`/api/students${q}`, { token }));

  test("Students page: admin sees all, teacher A exactly 10, B exactly 5, C none (never all)", async () => {
    const admin = await studentsPage(w.adminA);
    assert.ok(admin.total >= 15);
    const a = await studentsPage(t.A.token);
    assert.equal(a.total, 10);
    assert.deepEqual(ids(a.students), Array.from({ length: 10 }, (_, i) => byName[`ts${i}${w.tag}`]).sort());
    const b = await studentsPage(t.B.token);
    assert.equal(b.total, 5);
    assert.deepEqual(ids(b.students), [10, 11, 12, 13, 14].map((i) => byName[`ts${i}${w.tag}`]).sort());
    const c = await studentsPage(t.C.token);
    assert.equal(c.total, 0);
    assert.equal(c.students.length, 0);
  });

  test("search and filters stay inside the teacher's students", async () => {
    assert.equal((await studentsPage(t.A.token, `?q=ts12${w.tag}`)).total, 0, "B's student is not found by A's search");
    assert.equal((await studentsPage(t.B.token, `?q=ts12${w.tag}`)).total, 1);
    assert.equal((await studentsPage(t.B.token, `?teacherId=${t.A.user._id}`)).total, 0, "filtering by another teacher shows nothing extra");
  });

  test("Members area: each teacher gets exactly their students, with login ids and no password data", async () => {
    const a = await ok(api.get("/api/users", { token: t.A.token }));
    assert.equal(a.length, 10);
    assert.ok(a.every((u) => u.role === "student" && u.username && u.password === undefined && u.tokenVersion === undefined));
    assert.equal((await ok(api.get("/api/users", { token: t.B.token }))).length, 5);
    assert.equal((await ok(api.get("/api/users", { token: t.C.token }))).length, 0);
    assert.equal((await ok(api.get("/api/users?role=teacher", { token: t.A.token }))).length, 0);
    assert.ok((await ok(api.get("/api/users", { token: w.adminA }))).filter((u) => u.role === "student").length >= 15);
  });

  test("a teacher manages only their own students: profile, edit and password reset", async () => {
    const mine = byName[`ts8${w.tag}`]; // through the batch
    const theirs = byName[`ts12${w.tag}`];
    const full = await ok(api.get(`/api/users/${mine}`, { token: t.A.token }));
    assert.ok(full.email, "full profile of a batch student");
    const limited = await ok(api.get(`/api/users/${theirs}`, { token: t.A.token }));
    assert.equal(limited.email, undefined, "only the public card of another teacher's student");

    assert.equal((await api.put(`/api/users/${theirs}`, { token: t.A.token, body: { phone: "123" } })).status, 404);
    assert.equal((await api.post(`/api/users/${theirs}/reset-password`, { token: t.A.token })).status, 404);
    assert.equal((await api.put(`/api/users/${theirs}/location-override`, { token: t.A.token, body: { locationRestrictionEnabled: false } })).status, 404);

    const reset = await ok(api.post(`/api/users/${mine}/reset-password`, { token: t.A.token }));
    assert.ok(reset.tempPassword && !/\$2[aby]\$/.test(reset.tempPassword));
    assert.equal((await api.post("/api/auth/login", { body: { username: `ts8${w.tag}`, password: "Student#2026a" } })).status, 401, "the old password stops working");
    const relogin = await ok(api.post("/api/auth/login", { body: { username: `ts8${w.tag}`, password: reset.tempPassword } }));
    student.token = relogin.token;
    const edited = await ok(api.put(`/api/users/${mine}`, { token: t.A.token, body: { phone: "9999" } }));
    assert.equal((edited.user || edited).role, "student", "the student stays a student");
  });

  test("attendance team: dashboard, reports and marking count batch students too, never another teacher's", async () => {
    const dash = await ok(api.get("/api/dashboard/org?period=daily&role=student", { token: t.A.token }));
    assert.equal(dash.totalMembers, 10, "7 assigned + 3 through the batch");
    assert.equal((await ok(api.get("/api/dashboard/org?period=daily&role=student", { token: t.B.token }))).totalMembers, 5);
    assert.equal((await ok(api.get("/api/dashboard/org?period=daily&role=student", { token: t.C.token }))).totalMembers, 0);

    const batchKid = byName[`ts9${w.tag}`];
    assert.equal((await api.get(`/api/reports/user/${batchKid}`, { token: t.A.token })).status, 200, "report of a batch student");
    assert.equal((await api.get(`/api/reports/user/${byName[`ts12${w.tag}`]}`, { token: t.A.token })).status, 403, "not another teacher's student");
    assert.equal((await api.get("/api/reports/team", { token: t.A.token })).status, 200);

    const marked = await api.post("/api/attendance/mark-for-user", { token: t.A.token, body: { userId: batchKid, status: "present" } });
    assert.ok([200, 201].includes(marked.status), JSON.stringify(marked.body));
    assert.equal((await api.post("/api/attendance/mark-for-user", { token: t.A.token, body: { userId: byName[`ts13${w.tag}`], status: "present" } })).status, 403);
  });

  test("assignment changes update visibility at once", async () => {
    const moved = byName[`ts0${w.tag}`];
    await ok(api.put(`/api/users/${moved}/assign-teacher`, { token: w.adminA, body: { teacherId: t.B.user._id } }));
    assert.equal((await studentsPage(t.A.token)).total, 9);
    assert.equal((await studentsPage(t.B.token)).total, 6);
    assert.equal((await api.post(`/api/users/${moved}/reset-password`, { token: t.A.token })).status, 404);
    await ok(api.put(`/api/users/${moved}/assign-teacher`, { token: w.adminA, body: { teacherId: t.A.user._id } }));
    assert.equal((await studentsPage(t.A.token)).total, 10);
  });
});

describe("Leave Requests permissions", () => {
  const raise = (token, startDate) => api.post("/api/leaves", { token, body: { leaveType: "casual", startDate, endDate: startDate, reason: "Family" } });
  const decide = (token, id, status) => api.put(`/api/leaves/${id}/approve`, { token, body: { status } });

  test("Roles & Responsibilities lists Leave Requests and Reimbursements as their own sections", async () => {
    const catalog = await ok(api.get("/api/roles/catalog", { token: w.adminA }));
    const section = (s) => catalog.filter((c) => c.section === s).map((c) => c.key);
    assert.deepEqual(section("Leave Requests"), ["leaves", "leavesViewOwn", "leavesCreate", "leavesEditOwn", "leavesCancelOwn", "leavesViewAll", "leavesApprove", "leavesReject", "leavesManage"]);
    for (const key of ["reimbursementsCreate", "reimbursementsEditOwn", "reimbursementsCancelOwn", "reimbursementsApprove", "reimbursementsReject", "reimbursementsViewAll", "reimbursementsViewReports", "reimbursementsManage"]) {
      assert.ok(section("Reimbursements").includes(key), key);
    }
    const roles = await ok(api.get("/api/roles", { token: w.adminA }));
    const teacher = roles.find((r) => r.roleName === "teacher");
    assert.ok(teacher.permissions.some((p) => p.resource === "Leave Requests" && p._id === "leavesApprove"));
  });

  test("defaults: teachers and managers approve, employees and students submit and see their own", async () => {
    const perms = async (token) => (await ok(api.get("/api/auth/me", { token }))).permissions;
    const teacher = await perms(t.A.token);
    assert.equal(teacher.leavesApprove, true);
    assert.equal(teacher.leavesViewAll, false);
    const employee = await perms(eA.token);
    assert.equal(employee.leavesCreate, true);
    assert.equal(employee.leavesApprove, false);
    assert.equal((await perms(mA.token)).leavesReject, true);
  });

  test("a teacher decides their students' leave, not another teacher's, and never their own", async () => {
    const mineLeave = await ok(raise(student.token, "2027-01-11"), 201);
    const theirs = await login(api, `ts13${w.tag}`, "Student#2026a");
    const theirLeave = await ok(raise(theirs.token, "2027-01-12"), 201);
    assert.equal((await decide(t.A.token, theirLeave._id, "approved")).status, 403);
    assert.equal((await ok(decide(t.A.token, mineLeave._id, "approved"))).status, "approved");
    const listA = await ok(api.get("/api/leaves/org", { token: t.A.token }));
    assert.ok(listA.some((l) => l._id === mineLeave._id) && !listA.some((l) => l._id === theirLeave._id));
    const own = await ok(raise(t.A.token, "2027-01-13"), 201);
    assert.equal((await decide(t.A.token, own._id, "approved")).status, 403);
    assert.equal((await api.get("/api/leaves/org", { token: student.token })).status, 403, "students review nothing");
  });

  test("employees edit and cancel their own pending request, but can't decide others", async () => {
    const leave = await ok(raise(eA.token, "2027-02-01"), 201);
    const edited = await ok(api.put(`/api/leaves/${leave._id}`, { token: eA.token, body: { leaveType: "sick", startDate: "2027-02-02", endDate: "2027-02-02", reason: "Fever" } }));
    assert.equal(edited.leaveType, "sick");
    assert.equal((await api.put(`/api/leaves/${leave._id}`, { token: eB.token, body: { leaveType: "sick", startDate: "2027-02-03", endDate: "2027-02-03", reason: "x" } })).status, 403);
    assert.equal((await decide(eB.token, leave._id, "approved")).status, 403);
    await ok(decide(mA.token, leave._id, "approved"));
    assert.equal((await api.put(`/api/leaves/${leave._id}`, { token: eA.token, body: { leaveType: "sick", startDate: "2027-02-02", endDate: "2027-02-02", reason: "Fever" } })).status, 409, "decided requests are no longer editable by their owner");
    const other = await ok(raise(eA.token, "2027-02-10"), 201);
    assert.equal((await ok(api.put(`/api/leaves/${other._id}/cancel`, { token: eA.token }))).status, "cancelled");
    assert.equal((await api.del(`/api/leaves/${other._id}`, { token: eA.token })).status, 403, "deleting needs Manage Leave Requests");
  });

  test("an admin can switch a leave permission off for one person, and the API follows", async () => {
    await grant(eB, { leavesCreate: false });
    assert.equal((await raise(eB.token, "2027-03-01")).status, 403);
    assert.equal((await ok(api.get("/api/auth/me", { token: eB.token }))).permissions.leavesCreate, false);
    await grant(eB, { leavesCreate: true });
    await ok(raise(eB.token, "2027-03-01"), 201);
  });

  test("an Arranger custom role with View All and Approve decides any colleague's leave", async () => {
    const role = await ok(api.post("/api/roles", { token: w.adminA, body: { roleName: `Arranger ${w.tag}`, baseRole: "employee", permissions: ["leavesViewAll", "leavesApprove"] } }), 201);
    await ok(api.put(`/api/users/${arranger.user._id}`, { token: w.adminA, body: { roleIds: [role._id] } }));
    const leave = await ok(raise(eB.token, "2027-04-01"), 201);
    const list = await ok(api.get("/api/leaves/org", { token: arranger.token }));
    assert.ok(list.some((l) => l._id === leave._id));
    assert.equal((await decide(arranger.token, leave._id, "rejected")).status, 403, "Approve without Reject");
    assert.equal((await ok(decide(arranger.token, leave._id, "approved"))).status, "approved");
    const own = await ok(raise(arranger.token, "2027-04-02"), 201);
    assert.equal((await decide(arranger.token, own._id, "approved")).status, 403);
  });
});

describe("Reimbursement permissions", () => {
  const form = (fields = {}) => {
    const f = new FormData();
    const values = { title: "Taxi", category: "travel", amount: "250", expenseDate: "2026-11-20", description: "Client visit", approvers: JSON.stringify([mA.user._id]), ...fields };
    for (const [k, v] of Object.entries(values)) f.append(k, v);
    return f;
  };
  const raise = (token, fields) => api.post("/api/reimbursements", { token, form: form(fields) });
  const body = { title: "Taxi and lunch", category: "travel", amount: 400, expenseDate: "2026-11-21", description: "Client visit with lunch" };

  test("the requester edits and cancels their own pending request; nobody else can", async () => {
    const claim = await ok(raise(eA.token), 201);
    const edited = await ok(api.put(`/api/reimbursements/${claim._id}`, { token: eA.token, body }));
    assert.equal(edited.amount, 400);
    const detail = await ok(api.get(`/api/reimbursements/${claim._id}`, { token: eA.token }));
    assert.equal(detail.canEdit, true);
    assert.ok(detail.activity.some((a) => a.action === "edited" && /250/.test(a.details) && /400/.test(a.details)));
    assert.equal((await api.put(`/api/reimbursements/${claim._id}`, { token: mA.token, body })).status, 403);
    assert.equal((await api.post(`/api/reimbursements/${claim._id}/cancel`, { token: mA.token, body: {} })).status, 403);

    assert.equal((await ok(api.post(`/api/reimbursements/${claim._id}/cancel`, { token: eA.token, body: {} }))).status, "cancelled");
    assert.equal((await api.post(`/api/reimbursements/${claim._id}/pay`, { token: mA.token, body: { paidAt: "2026-11-22T10:00:00Z" } })).status, 409);
    assert.equal((await api.put(`/api/reimbursements/${claim._id}`, { token: eA.token, body })).status, 409);
  });

  test("a paid request can't be edited or cancelled by its requester", async () => {
    const claim = await ok(raise(eA.token), 201);
    await ok(api.post(`/api/reimbursements/${claim._id}/pay`, { token: mA.token, body: { paidAt: "2026-11-22T10:00:00Z" } }));
    assert.equal((await api.put(`/api/reimbursements/${claim._id}`, { token: eA.token, body })).status, 409);
    assert.equal((await api.post(`/api/reimbursements/${claim._id}/cancel`, { token: eA.token, body: {} })).status, 409);
  });

  test("switching Edit Own Pending Requests off refuses the edit", async () => {
    const claim = await ok(raise(eB.token), 201);
    await grant(eB, { reimbursementsEditOwn: false });
    assert.equal((await api.put(`/api/reimbursements/${claim._id}`, { token: eB.token, body })).status, 403);
    await grant(eB, { reimbursementsEditOwn: true });
  });

  test("a Staff custom role with Manage Reimbursements settles any request and sets limits, never its own", async () => {
    assert.equal((await api.post("/api/reimbursements/policies", { token: eA.token, body: { type: "travel", maxAmount: 5000 } })).status, 403);
    const role = await ok(api.post("/api/roles", { token: w.adminA, body: { roleName: `Staff ${w.tag}`, baseRole: "member", permissions: ["reimbursements", "reimbursementsManage", "reimbursementsApprove", "reimbursementsReject", "reimbursementsCreate"] } }), 201);
    await ok(api.put(`/api/users/${staff.user._id}`, { token: w.adminA, body: { roleIds: [role._id] } }));
    await ok(api.post("/api/reimbursements/policies", { token: staff.token, body: { type: "travel", maxAmount: 5000 } }));

    const claim = await ok(raise(eA.token), 201);
    const seen = await ok(api.get(`/api/reimbursements/${claim._id}`, { token: staff.token }));
    assert.equal(seen.canPay, true, "not an approver, but Manage settles any open request");
    await ok(api.post(`/api/reimbursements/${claim._id}/pay`, { token: staff.token, body: { paidAt: "2026-11-22T10:00:00Z" } }));

    const own = await ok(raise(staff.token), 201);
    assert.equal((await api.post(`/api/reimbursements/${own._id}/pay`, { token: staff.token, body: { paidAt: "2026-11-22T10:00:00Z" } })).status, 403);
  });

  test("students and people without the switches can't reach reimbursements", async () => {
    assert.equal((await api.get("/api/reimbursements", { token: student.token })).status, 403);
    assert.equal((await raise(t.C.token)).status, 403, "teachers raise requests only once their admin ticks Reimbursements");
  });
});
