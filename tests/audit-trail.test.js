const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

// The newest entries for one action, as the org admin reads the activity log.
const entries = async (token, action) => {
  // The log is written just after the response; give it a moment.
  await new Promise((r) => setTimeout(r, 300));
  const res = await ok(api.get(`/api/activity-logs?action=${action}&limit=50`, { token }));
  return res.logs;
};

describe("audit history", () => {
  test("creating and changing a member is recorded, without the password", async () => {
    const made = await ok(api.post("/api/users", { token: w.adminC, body: { username: `aud${w.tag}`, email: `aud${w.tag}@example.test`, firstName: "Aud", lastName: "It", role: "employee", password: "Secret#2026a" } }), 201);
    const created = (await entries(w.adminC, "user_created")).filter((e) => e.details.includes(`aud${w.tag}`));
    assert.equal(created.length, 1);
    assert.ok(!JSON.stringify(await entries(w.adminC, "user_created")).includes("Secret#2026a"));
    await ok(api.put(`/api/users/${made.user._id}`, { token: w.adminC, body: { isActive: false, password: "Another#2026a" } }));
    const updated = await entries(w.adminC, "user_updated");
    assert.match(updated[0].details, /isActive=false/);
    assert.ok(!updated[0].details.includes("Another#2026a"));
  });

  test("a refused change writes nothing", async () => {
    assert.equal((await api.post("/api/users", { token: w.e1.token, body: { username: `nope${w.tag}`, email: `nope${w.tag}@example.test`, firstName: "N", lastName: "O", role: "employee", password: "Secret#2026a" } })).status, 403);
    const created = (await entries(w.adminC, "user_created")).filter((e) => e.details.includes(`nope${w.tag}`));
    assert.equal(created.length, 0);
  });

  test("leave decisions, lead transfers and role changes are recorded", async () => {
    const leave = await ok(api.post("/api/leaves", { token: w.e1.token, body: { leaveType: "casual", startDate: "2026-12-01", endDate: "2026-12-01", reason: "Family" } }), 201);
    await ok(api.put(`/api/leaves/${leave._id}/approve`, { token: w.manager.token, body: { status: "approved" } }));
    assert.match((await entries(w.adminC, "leave_reviewed"))[0].details, /status=approved/);

    const lead = await ok(api.post("/api/enquiries", { token: w.adminC, body: { name: "Audit Lead", phone: "9855500001", assignedTo: w.e1.user._id } }), 201);
    await ok(api.put(`/api/enquiries/${lead._id}`, { token: w.adminC, body: { assignedTo: w.e2.user._id } }));
    assert.match((await entries(w.adminC, "lead_updated"))[0].details, new RegExp(`assignedTo=${w.e2.user._id}`));

    const role = await ok(api.post("/api/roles", { token: w.adminC, body: { roleName: `Counsellor ${w.tag}`, baseRole: "employee" } }), 201);
    await ok(api.put(`/api/roles/${role._id}`, { token: w.adminC, body: { baseRole: "manager" } }));
    assert.equal((await entries(w.adminC, "role_created")).length, 1);
    assert.equal((await entries(w.adminC, "role_updated")).length, 1);
  });

  test("the log can't be edited or deleted, and only staff read it", async () => {
    const [entry] = (await entries(w.adminC, "user_created")).filter((e) => e.details.includes(`aud${w.tag}`));
    assert.equal((await api.put(`/api/activity-logs/${entry._id}`, { token: w.adminC, body: { details: "changed" } })).status, 404);
    assert.equal((await api.del(`/api/activity-logs/${entry._id}`, { token: w.adminC })).status, 404);
    assert.equal((await api.get("/api/activity-logs", { token: w.e1.token })).status, 403);
    assert.equal((await api.get("/api/activity-logs", { token: w.s1.token })).status, 403);
  });

  test("another organization's admin never sees these entries", async () => {
    assert.ok(!(await entries(w.adminA, "user_created")).some((e) => e.details.includes(`aud${w.tag}`)));
  });
});
