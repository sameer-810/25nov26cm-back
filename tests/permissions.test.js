const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const url = (person) => `/api/tool-access/permissions/${person.user._id}`;
const setPerms = (adminToken, person, permissions) => api.put(url(person), { token: adminToken, body: { permissions } });
const me = async (person) => (await api.get("/api/auth/me", { token: person.token })).body.permissions;

describe("individual permissions", () => {
  test("defaults match each role, and the admin sees them with their source", async () => {
    const res = await api.get(url(w.e1), { token: w.adminC });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const byKey = Object.fromEntries(res.body.permissions.map((p) => [p.key, p]));
    assert.equal(byKey.attendance.on, true);
    assert.equal(byKey.attendance.byRole, true);
    assert.equal(byKey.teamTimeTracking.on, false);
    assert.equal(byKey.teamTimeTracking.byRole, false);
    assert.equal(byKey.mcq, undefined, "academy-only permissions aren't offered in a company");
    assert.equal(byKey.admissions, undefined);
    const mine = await me(w.e1);
    assert.equal(mine.attendance, true);
    assert.equal(mine.teamTimeTracking, false);
  });

  test("switching a role permission off works at once, for that person only, and is audited", async () => {
    assert.equal((await api.get("/api/attendance/my", { token: w.e1.token })).status, 200);
    const off = await setPerms(w.adminC, w.e1, { attendance: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const denied = await api.get("/api/attendance/my", { token: w.e1.token });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.permission, "attendance");
    assert.equal((await api.get("/api/attendance/my", { token: w.e2.token })).status, 200);
    assert.equal((await me(w.e1)).attendance, false);

    const logs = await api.get("/api/activity-logs?limit=50", { token: w.adminC });
    const entries = logs.body.logs || logs.body;
    assert.ok(entries.some((l) => l.action === "permissions_updated" && /attendance=off/.test(l.details)), JSON.stringify(entries).slice(0, 300));

    await setPerms(w.adminC, w.e1, { attendance: true });
    assert.equal((await api.get("/api/attendance/my", { token: w.e1.token })).status, 200);
  });

  test("a permission outside the role can be granted, without widening other access", async () => {
    assert.equal((await api.get("/api/timetracking/org", { token: w.e1.token })).status, 403);
    assert.equal((await setPerms(w.adminC, w.e1, { teamTimeTracking: true })).status, 200);
    assert.equal((await api.get("/api/timetracking/org", { token: w.e1.token })).status, 200);
    // Still not an admin: admin-only pages stay closed.
    assert.equal((await api.get("/api/tool-access", { token: w.e1.token })).status, 403);
    await setPerms(w.adminC, w.e1, { teamTimeTracking: false });
    assert.equal((await api.get("/api/timetracking/org", { token: w.e1.token })).status, 403);
  });

  test("a student can be given time tracking, and a teacher can lose MCQ", async () => {
    const entry = { taskName: "Revision", startTime: "11:00", endTime: "12:00" };
    assert.equal((await api.post("/api/timetracking", { token: w.s1.token, body: entry })).status, 403);
    assert.equal((await setPerms(w.adminA, w.s1, { timeTracking: true })).status, 200);
    assert.equal((await api.post("/api/timetracking", { token: w.s1.token, body: entry })).status, 201);

    assert.equal((await setPerms(w.adminA, w.teacher2, { mcq: false })).status, 200);
    assert.equal((await api.get("/api/mcq/tests", { token: w.teacher2.token })).status, 403);
    assert.equal((await api.get("/api/mcq/tests", { token: w.teacher1.token })).status, 200);
    await setPerms(w.adminA, w.teacher2, { mcq: true });
    assert.equal((await api.get("/api/mcq/tests", { token: w.teacher2.token })).status, 200);
  });

  test("only permissions the person can be offered are accepted", async () => {
    assert.equal((await setPerms(w.adminC, w.e1, { admissions: true })).status, 400, "academy-only in a company");
    assert.equal((await setPerms(w.adminA, w.s1, { teamReports: true })).status, 400, "not grantable to a student");
    assert.equal((await setPerms(w.adminC, w.e1, { nope: true })).status, 400);
    assert.equal((await setPerms(w.adminC, w.e1, { attendance: "yes" })).status, 400);
  });

  test("a feature the organization switched off is not offered", async () => {
    await api.put(`/api/organizations/${w.C.organization._id}`, { token: w.superToken, body: { features: { timeTracking: false } } });
    const res = await api.get(url(w.e2), { token: w.adminC });
    assert.ok(!res.body.permissions.some((p) => p.key === "timeTracking"));
    assert.equal((await setPerms(w.adminC, w.e2, { timeTracking: true })).status, 400);
    await api.put(`/api/organizations/${w.C.organization._id}`, { token: w.superToken, body: { features: { timeTracking: true } } });
  });

  test("only an admin of the person's own organization can change them", async () => {
    assert.equal((await api.get(url(w.e1), { token: w.adminA })).status, 404);
    assert.equal((await setPerms(w.adminA, w.e1, { attendance: false })).status, 404);
    assert.equal((await setPerms(w.manager.token, w.e1, { attendance: false })).status, 403);
    assert.equal((await api.get(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.e2.token })).status, 403);
  });

  test("Tickets is compulsory: there is no switch, and an admin can't take it away", async () => {
    assert.equal((await setPerms(w.adminC, w.e2, { tickets: false })).status, 400);
    assert.equal((await api.get("/api/tickets", { token: w.e2.token })).status, 200);
    assert.equal((await me(w.e2)).tickets, true);
    const shown = (await api.get(url(w.e2), { token: w.adminC })).body;
    assert.ok(!JSON.stringify(shown).includes("\"tickets\""), "the Edit Member switches no longer list Tickets");
  });
});
