// Manager and Employee permissions can be edited per organization; holders update at once, new members
// start from the edited list, and a reset restores the built-in defaults.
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
});
after(async () => {
  if (server) await server.stop();
});

const me = async (token) => (await api.get("/api/auth/me", { token })).body.permissions;
const edit = (token, name, body) => api.put(`/api/roles/system/${name}`, { token, body });
const listed = async (token, name) => (await api.get("/api/roles", { token })).body.find((r) => r.roleName === name);

test("only an admin edits Manager or Employee, and only those two", async () => {
  assert.equal((await edit(w.manager.token, "employee", { permissions: ["attendance"] })).status, 403);
  assert.equal((await edit(w.adminC, "teacher", { permissions: ["attendance"] })).status, 403);
  assert.equal((await edit(w.adminC, "employee", { permissions: ["nope"] })).status, 400);
  assert.equal((await edit(w.adminC, "employee", {})).status, 400);
});

test("editing Employee updates holders and new members, in this organization only, and reset restores it", async () => {
  const before = await me(w.e1.token);
  assert.equal(before.attendance, true);
  assert.equal((await listed(w.adminC, "employee")).editable, true);
  const res = await edit(w.adminC, "employee", { permissions: ["timeTracking"] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.updated >= 2);
  assert.equal((await me(w.e1.token)).attendance, false, "a holder loses what was removed, at once");
  assert.equal((await api.get("/api/attendance/my", { token: w.e1.token })).status, 403);
  const added = await createUser(api, w.adminC, { username: `nemp${w.tag}`, firstName: "N", lastName: "E", role: "employee" });
  assert.equal((await me(added.token)).attendance, false, "a new employee starts from the edited list");
  assert.equal((await listed(w.adminC, "employee")).edited, true);
  assert.equal((await me((await login(api, w.manager.user.username, "Member#2026a")).token)).attendance, true, "Manager is untouched");
  assert.equal((await listed(w.adminA, "employee")).edited, false, "another organization is unaffected");

  const reset = await edit(w.adminC, "employee", { reset: true });
  assert.equal(reset.status, 200);
  assert.equal((await me(w.e1.token)).attendance, true);
  assert.equal((await listed(w.adminC, "employee")).edited, false);
});
