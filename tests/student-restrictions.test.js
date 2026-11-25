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

describe("students see only what is theirs", () => {
  test("staff-only lists refuse a student, even by direct API call", async () => {
    for (const route of [
      "/api/departments", "/api/projects", "/api/tasks", "/api/attendance/org-stats",
      "/api/document-templates", "/api/mcq/pdf-templates", "/api/mcq/settings",
    ]) {
      const res = await api.get(route, { token: w.s1.token });
      assert.equal(res.status, 403, `${route} answered a student with ${res.status}`);
    }
  });

  test("the same lists still answer the staff who use them", async () => {
    for (const [route, token] of [
      ["/api/departments", w.adminC], ["/api/projects", w.manager.token], ["/api/tasks", w.e1.token],
      ["/api/attendance/org-stats", w.adminA], ["/api/document-templates", w.teacher1.token],
      ["/api/mcq/pdf-templates", w.teacher1.token], ["/api/mcq/settings", w.adminA],
    ]) {
      const res = await api.get(route, { token });
      assert.equal(res.status, 200, `${route}: ${res.status} ${JSON.stringify(res.body)}`);
    }
  });

  test("productivity shows a student only their own logs and no leaderboard", async () => {
    const res = await api.get(`/api/productivity?userId=${w.s2.user._id}`, { token: w.s1.token });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.topPerformers, []);
    assert.ok(res.body.logs.every((l) => String(l.userId?._id || l.userId) === String(w.s1.user._id)));
  });

  test("a student cannot log time unless an admin opened Time Tracking to them", async () => {
    const entry = { taskName: "Homework", startTime: "09:00", endTime: "10:00" };
    assert.equal((await api.post("/api/timetracking", { token: w.s1.token, body: entry })).status, 403);
    assert.equal((await api.get("/api/timetracking/my", { token: w.s1.token })).status, 403);

    const grant = await api.put("/api/tool-access", { token: w.adminA, body: { updates: [{ userId: w.s2.user._id, timeTracking: true }] } });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    const allowed = await api.post("/api/timetracking", { token: w.s2.token, body: entry });
    assert.equal(allowed.status, 201, JSON.stringify(allowed.body));

    // Staff time tracking is unchanged.
    assert.equal((await api.post("/api/timetracking", { token: w.e1.token, body: entry })).status, 201);
  });
});
