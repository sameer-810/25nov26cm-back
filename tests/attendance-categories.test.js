// The admin's attendance tabs in an academy: Students, Teachers, Members (employees and Member
// accounts), Others (managers). Each person is listed in exactly one tab, by their system role.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let manager;
let employee; // holds a custom role whose base is employee
let member;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const listed = async (roleFilter, token = w.adminA) =>
  (await ok(api.get(`/api/attendance/daily-list?roleFilter=${roleFilter}`, { token }))).members.map((m) => String(m._id));

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  // Sessions that have already started whatever the clock says, so "absent" can be marked.
  for (const policy of (await api.get("/api/policy", { token: w.adminA })).body) {
    await api.put(`/api/policy/${policy._id}`, { token: w.adminA, body: { startTime: "00:00" } });
  }
  manager = await createUser(api, w.adminA, { username: `cm${w.tag}`, firstName: "Mana", lastName: "Ger", role: "manager" });
  const counsellor = await ok(api.post("/api/roles", { token: w.adminA, body: { roleName: `Counsellor ${w.tag}`, baseRole: "employee" } }), 201);
  employee = await createUser(api, w.adminA, { username: `ce${w.tag}`, firstName: "Coun", lastName: "Sellor", roleId: counsellor._id });
  member = await createUser(api, w.adminA, { username: `cb${w.tag}`, firstName: "Mem", lastName: "Ber", role: "member" }, { tools: false });
  await ok(api.put(`/api/tool-access/permissions/${member.user._id}`, { token: w.adminA, body: { permissions: { attendance: true } } }));
});

after(async () => {
  if (server) await server.stop();
});

test("each person appears in exactly one tab, custom roles by their base role", async () => {
  assert.equal(employee.user.role, "employee");
  const tabs = {
    student: await listed("student"),
    teacher: await listed("teacher"),
    member: await listed("employee,member"),
    other: await listed("manager"),
  };
  assert.deepEqual(tabs.student.sort(), [w.s1.user._id, w.s2.user._id].sort());
  assert.deepEqual(tabs.teacher.sort(), [w.teacher1.user._id, w.teacher2.user._id].sort());
  assert.deepEqual(tabs.member.sort(), [employee.user._id, member.user._id].sort());
  assert.deepEqual(tabs.other, [manager.user._id]);
  const all = Object.values(tabs).flat();
  assert.equal(new Set(all).size, all.length, "nobody is in two tabs");
  assert.deepEqual(new Set(await listed("")), new Set(all), "the tabs together hold everyone the admin marks");
});

test("present and absent, one by one and in bulk, work in the Member and Other tabs", async () => {
  await ok(api.post("/api/attendance/mark-bulk", { token: w.adminA, body: { userIds: [employee.user._id, member.user._id], status: "present" } }));
  await ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: manager.user._id, status: "present" } }), 201);
  await ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: manager.user._id, status: "absent" } }));
  const rows = (await ok(api.get("/api/attendance/daily-list?roleFilter=employee,member", { token: w.adminA }))).members;
  assert.ok(rows.every((r) => r.status === "present" && r.attendanceId));
  const records = await ok(api.get(`/api/attendance/org?userId=${manager.user._id}`, { token: w.adminA }));
  assert.equal(records.length, 1, "one record for the day, changed in place");
  const others = await ok(api.get("/api/attendance/org?roleFilter=employee,member", { token: w.adminA }));
  assert.ok(others.length >= 2 && others.every((r) => ["employee", "member"].includes(r.userId.role)));
  const trail = await ok(api.get(`/api/attendance/history?userId=${manager.user._id}`, { token: w.adminA }));
  assert.ok(trail.some((h) => h.newStatus === "absent"), "the change is in the history");
});

test("a list of roles is checked role by role, and stays inside the organization", async () => {
  assert.equal((await api.get("/api/attendance/daily-list?roleFilter=student,employee", { token: w.teacher1.token })).status, 403);
  assert.equal((await api.get("/api/attendance/daily-list?roleFilter=org_admin", { token: w.adminA })).status, 403);
  const otherOrg = await listed("employee,member", w.adminB);
  assert.ok(![employee.user._id, member.user._id].some((id) => otherOrg.includes(id)));
});

test("summary cards count only the tab's own people; unmarked people are never counted as present", async () => {
  await ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: w.s1.user._id, status: "present" } }), 201);
  const summary = async (roleFilter) => (await ok(api.get(`/api/attendance/daily-list?roleFilter=${roleFilter}`, { token: w.adminA }))).summary;
  assert.deepEqual(await summary("student"), { present: 1, late: 0, absent: 0, total: 2, percentage: 50 });
  assert.deepEqual(await summary("teacher"), { present: 0, late: 0, absent: 0, total: 2, percentage: 0 });
  assert.deepEqual(await summary("employee,member"), { present: 2, late: 0, absent: 0, total: 2, percentage: 100 });
  assert.deepEqual(await summary("manager"), { present: 0, late: 0, absent: 1, total: 1, percentage: 0 });
  await ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: w.s2.user._id, status: "late" } }), 201);
  assert.deepEqual(await summary("student"), { present: 1, late: 1, absent: 0, total: 2, percentage: 100 });
});
