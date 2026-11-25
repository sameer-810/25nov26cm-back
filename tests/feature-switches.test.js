const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, login } = require("./helpers");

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

const setFeatures = (orgId, features) => api.put(`/api/organizations/${orgId}`, { token: w.superToken, body: { features } });

// One read endpoint per switch, called as a user who normally may use it.
const PROBES = {
  attendance: ["/api/attendance/my", () => w.e1.token],
  leaves: ["/api/leaves/my", () => w.e1.token],
  timeTracking: ["/api/timetracking/my", () => w.e1.token],
  tasks: ["/api/tasks", () => w.e1.token],
  projects: ["/api/projects", () => w.manager.token],
  departments: ["/api/departments", () => w.adminC],
  chat: ["/api/chat/conversations", () => w.e1.token],
};

test("attendance reports follow the Attendance switch", async () => {
  const orgId = w.C.organization._id;
  assert.equal((await api.get("/api/reports/my?period=monthly&format=xlsx", { token: w.e1.token })).status, 200);
  await setFeatures(orgId, { attendance: false });
  assert.equal((await api.get("/api/reports/my?period=monthly&format=xlsx", { token: w.e1.token })).status, 403);
  await setFeatures(orgId, { attendance: true });
});

describe("organization feature switches", () => {
  test("every switch is open by default", async () => {
    for (const [feature, [route, token]] of Object.entries(PROBES)) {
      const res = await api.get(route, { token: token() });
      assert.equal(res.status, 200, `${feature}: ${route} refused while on (${JSON.stringify(res.body)})`);
    }
  });

  test("switching a feature off blocks its API at once, for every role, and on again restores it", async () => {
    const orgId = w.C.organization._id;
    const off = await setFeatures(orgId, Object.fromEntries(Object.keys(PROBES).map((k) => [k, false])));
    assert.equal(off.status, 200, JSON.stringify(off.body));
    for (const [feature, [route, token]] of Object.entries(PROBES)) {
      const res = await api.get(route, { token: token() });
      assert.equal(res.status, 403, `${feature}: ${route} answered ${res.status} while off`);
      assert.equal(res.body.feature, feature);
    }
    // The org admin can't switch a feature back on that the Super Admin turned off.
    const byAdmin = await api.patch("/api/organizations/my/features", { token: w.adminC, body: { features: { attendance: true } } });
    assert.equal(byAdmin.status, 403);

    await setFeatures(orgId, Object.fromEntries(Object.keys(PROBES).map((k) => [k, true])));
    for (const [feature, [route, token]] of Object.entries(PROBES)) {
      assert.equal((await api.get(route, { token: token() })).status, 200, `${feature} still refused after switching on`);
    }
  });

  test("another organization is untouched", async () => {
    await setFeatures(w.C.organization._id, { leaves: false });
    assert.equal((await api.get("/api/leaves/my", { token: w.s1.token })).status, 200);
    assert.equal((await api.get("/api/leaves/my", { token: w.e1.token })).status, 403);
    await setFeatures(w.C.organization._id, { leaves: true });
  });

  test("MCQ has its own switch, which also closes share links", async () => {
    const orgId = w.A.organization._id;
    assert.equal((await api.get("/api/mcq/student/assignments", { token: w.s1.token })).status, 200);
    assert.equal((await setFeatures(orgId, { mcq: false })).status, 200);
    assert.equal((await api.get("/api/mcq/student/assignments", { token: w.s1.token })).status, 403);
    assert.equal((await api.get("/api/mcq/tests", { token: w.teacher1.token })).status, 403);
    // Probing a share link answers as if the test did not exist.
    assert.equal((await api.get(`/api/mcq/public/test/${"a".repeat(32)}/info`)).status, 404);
    await setFeatures(orgId, { mcq: true });
    assert.equal((await api.get("/api/mcq/tests", { token: w.teacher1.token })).status, 200);
  });

  test("features chosen when creating an organization are saved and locked", async () => {
    const res = await api.post("/api/organizations", {
      token: w.superToken,
      body: {
        name: `Feat ${w.tag}`, type: "company", adminFirstName: "F", adminLastName: "A", adminEmail: `feat${w.tag}@example.test`,
        adminUsername: `feat${w.tag}`, adminPassword: "OrgAdmin#2026", features: { chat: false, tasks: false },
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const admin = (await login(api, `feat${w.tag}`, "OrgAdmin#2026")).token;
    assert.equal((await api.get("/api/chat/conversations", { token: admin })).status, 403);
    assert.equal((await api.get("/api/tasks", { token: admin })).status, 403);
    assert.equal((await api.get("/api/projects", { token: admin })).status, 200);
    const me = await api.get("/api/auth/me", { token: admin });
    assert.equal(me.body.organizationId.features.chat, false);
    assert.equal(me.body.organizationId.features.mcq !== false, true);
  });

  test("an unknown feature name is refused", async () => {
    assert.equal((await setFeatures(w.C.organization._id, { nope: false })).status, 400);
  });
});
