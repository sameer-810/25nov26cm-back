const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser, login } = require("./helpers");

let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  // Sessions that have already started whatever the clock says, so "absent" can be marked.
  for (const policy of (await api.get("/api/policy", { token: w.adminA })).body) {
    await api.put(`/api/policy/${policy._id}`, { token: w.adminA, body: { startTime: "00:00" } });
  }
});

after(async () => {
  if (server) await server.stop();
});

const status = async (promise) => (await promise).status;
const member = (token, username, memberAccess) =>
  createUser(api, token, { username: `${username}${w.tag}`, firstName: "Mem", lastName: username, role: "member", memberAccess }, { tools: false });

// One call from each restricted area a member must never reach.
// Tickets are not here: every account, a "member" included, can raise and follow its own tickets.
const RESTRICTED = ["/api/attendance/my", "/api/leaves/my", "/api/users", "/api/enquiries", "/api/documents", "/api/organizations/my"];

test("a member with no switches is allowed (Tickets are always on), and only an admin can create one", async () => {
  const none = await api.post("/api/users", { token: w.adminA, body: { username: `none${w.tag}`, firstName: "No", lastName: "Feature", email: `none${w.tag}@example.test`, role: "member", password: "Member#2026a" } });
  assert.equal(none.status, 201, JSON.stringify(none.body));
  const byTeacher = await api.post("/api/users", { token: w.teacher1.token, body: { username: `tm${w.tag}`, firstName: "T", lastName: "M", email: `tm${w.tag}@example.test`, role: "member", password: "Member#2026a", memberAccess: { mcq: true } } });
  assert.equal(byTeacher.status, 403);
});

test("an MCQ-only member reaches MCQ and nothing else", async () => {
  const m = await member(w.adminA, "mcq", { mcq: true });
  assert.equal(m.user.role, "member");
  assert.equal(await status(api.get("/api/mcq/questions", { token: m.token })), 200);
  assert.equal(await status(api.get("/api/timetracking/my", { token: m.token })), 403);
  for (const route of RESTRICTED) assert.equal(await status(api.get(route, { token: m.token })), 403, route);
  assert.equal(await status(api.get("/api/auth/me", { token: m.token })), 200);
  assert.equal(await status(api.get("/api/notifications", { token: m.token })), 200);
  assert.equal(await status(api.get("/api/tickets", { token: m.token })), 200);
});

test("a Time Tracking-only member reaches Time Tracking and nothing else", async () => {
  const m = await member(w.adminC, "time", { timeTracking: true });
  assert.equal(await status(api.get("/api/timetracking/my", { token: m.token })), 200);
  assert.equal(await status(api.get("/api/mcq/questions", { token: m.token })), 403);
  for (const route of RESTRICTED) assert.equal(await status(api.get(route, { token: m.token })), 403, route);
});

test("a member with both features reaches both", async () => {
  const m = await member(w.adminA, "both", { mcq: true, timeTracking: true });
  assert.equal(await status(api.get("/api/mcq/questions", { token: m.token })), 200);
  assert.equal(await status(api.get("/api/timetracking/my", { token: m.token })), 200);
  assert.equal(await status(api.get("/api/attendance/my", { token: m.token })), 403);
});

test("the admin can change a member's features later", async () => {
  const m = await member(w.adminA, "later", { mcq: true });
  const change = await api.put("/api/tool-access", { token: w.adminA, body: { updates: [{ userId: m.user._id, mcq: false, timeTracking: true }] } });
  assert.equal(change.status, 200, JSON.stringify(change.body));
  assert.equal(await status(api.get("/api/mcq/questions", { token: m.token })), 403);
  assert.equal(await status(api.get("/api/timetracking/my", { token: m.token })), 200);
});

test("an existing manager gets Member access without losing their role or other access", async () => {
  const grant = await api.put("/api/tool-access", { token: w.adminC, body: { updates: [{ userId: w.manager.user._id, timeTracking: true }] } });
  assert.equal(grant.status, 200);
  const me = (await login(api, `mg${w.tag}`, w.manager.password)).user;
  assert.equal(me.role, "manager");
  assert.equal(me.permissions.tickets, true);
  assert.equal(me.permissions.crm, true);
  assert.equal(me.permissions.timeTracking, true);
  assert.equal(await status(api.get("/api/users", { token: w.manager.token })), 200);
  assert.equal(await status(api.get("/api/enquiries", { token: w.manager.token })), 200);
});

test("an existing teacher with MCQ access stays a teacher, and a student with the flag does not become staff", async () => {
  await api.put("/api/tool-access", { token: w.adminA, body: { updates: [{ userId: w.teacher1.user._id, mcq: true }, { userId: w.s2.user._id, mcq: true }] } });
  const teacher = (await login(api, `t1${w.tag}`, w.teacher1.password)).user;
  assert.equal(teacher.role, "teacher");
  assert.equal(await status(api.get("/api/mcq/questions", { token: w.teacher1.token })), 200);
  assert.equal(await status(api.get("/api/mcq/questions", { token: w.s2.token })), 403);
});

test("a member with the Attendance switch checks in and out, and the admin sees them in the daily list", async () => {
  const m = await member(w.adminA, "att");
  const plain = await member(w.adminA, "noatt", { mcq: true });
  assert.equal(await status(api.get("/api/attendance/my", { token: m.token })), 403);
  assert.equal(await status(api.post("/api/attendance/mark", { token: m.token, body: {} })), 403);

  const grant = await api.put(`/api/tool-access/permissions/${m.user._id}`, { token: w.adminA, body: { permissions: { attendance: true } } });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  const me = await api.get("/api/auth/me", { token: m.token });
  assert.equal(me.body.permissions.attendance, true);

  const checkIn = await api.post("/api/attendance/mark", { token: m.token, body: {} });
  assert.equal(checkIn.status, 201, JSON.stringify(checkIn.body));
  assert.equal(checkIn.body.status, "pending", "a member's check-in waits for the admin");
  const asked = (await api.get("/api/notifications", { token: w.adminA })).body;
  assert.ok((asked.notifications || asked).some((n) => n.title === "Attendance needs approval" && String(n.relatedId) === String(checkIn.body._id)), "the admin is told");
  const today = await api.get("/api/dashboard/personal", { token: m.token });
  assert.equal(today.status, 200);
  assert.equal(today.body.hasActiveSession, true);
  assert.equal(await status(api.post("/api/attendance/checkout", { token: m.token, body: {} })), 200);
  assert.equal((await api.get("/api/dashboard/personal", { token: m.token })).body.hasActiveSession, false);
  assert.equal((await api.get("/api/attendance/my", { token: m.token })).body.length, 1);
  assert.equal(await status(api.get("/api/organizations/my", { token: m.token })), 200);

  // Attendance opens nothing else, and changes no organization setting.
  for (const route of ["/api/leaves/my", "/api/users", "/api/documents", "/api/dashboard/org", "/api/policy"]) {
    assert.equal(await status(api.get(route, { token: m.token })), 403, route);
  }
  assert.equal(await status(api.put("/api/organizations/my/location", { token: m.token, body: { allowedRadius: 5 } })), 403);

  const list = await api.get("/api/attendance/daily-list?roleFilter=member", { token: w.adminA });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const ids = list.body.members.map((p) => String(p._id));
  assert.ok(ids.includes(String(m.user._id)), "the member with Attendance is listed");
  assert.ok(!ids.includes(String(plain.user._id)), "a member without Attendance is not listed");

  // The admin sees the request with both times, and only the admin approves it.
  const row = list.body.members.find((p) => String(p._id) === String(m.user._id));
  assert.equal(row.status, "pending");
  assert.ok(row.checkInTime && row.checkOutTime, "check-in and check-out times are shown");
  assert.equal(await status(api.put(`/api/attendance/${row.attendanceId}/approve`, { token: w.teacher1.token, body: { status: "present" } })), 403);
  assert.equal(await status(api.put(`/api/attendance/${row.attendanceId}/approve`, { token: w.adminA, body: { status: "present" } })), 200);
  assert.equal((await api.get("/api/attendance/my", { token: m.token })).body[0].status, "present");

  // Only the admin marks a member, and only one who has Attendance.
  assert.equal(await status(api.post("/api/attendance/mark-for-user", { token: w.teacher1.token, body: { userId: m.user._id, status: "present" } })), 403);
  assert.equal(await status(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: plain.user._id, status: "present" } })), 403);
  assert.equal(await status(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: m.user._id, status: "absent" } })), 200);
});

test("an admin of another organization can't change this organization's members", async () => {
  const m = await member(w.adminA, "cross", { mcq: true });
  const res = await api.put("/api/tool-access", { token: w.adminB, body: { updates: [{ userId: m.user._id, timeTracking: true }] } });
  assert.equal(res.status, 400);
});
