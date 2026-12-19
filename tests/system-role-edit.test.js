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

test("only an admin edits Manager, Employee, Teacher or Student, and only those", async () => {
  assert.equal((await edit(w.manager.token, "employee", { permissions: ["attendance"] })).status, 403);
  assert.equal((await edit(w.teacher1.token, "student", { permissions: ["attendance"] })).status, 403);
  assert.equal((await edit(w.adminC, "org_admin", { permissions: ["attendance"] })).status, 403);
  assert.equal((await edit(w.adminC, "member", { permissions: ["attendance"] })).status, 403);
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

test("Teacher and Student can be edited the same way, holders update at once, and reset restores them", async () => {
  assert.equal((await listed(w.adminA, "teacher")).editable, true);
  assert.equal((await listed(w.adminA, "student")).editable, true);
  assert.equal((await me(w.teacher1.token)).mcq, true);
  const teacherKeys = (await listed(w.adminA, "teacher")).permissionKeys.filter((k) => k !== "mcq");
  const t = await edit(w.adminA, "teacher", { permissions: teacherKeys });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.equal((await me(w.teacher1.token)).mcq, false, "a teacher loses MCQ at once");
  assert.equal((await me(w.teacher2.token)).mcq, false);
  assert.equal((await me(w.s1.token)).mcq, true, "students are untouched");

  assert.equal((await me(w.s1.token)).fees, true);
  const studentKeys = (await listed(w.adminA, "student")).permissionKeys.filter((k) => k !== "fees");
  await edit(w.adminA, "student", { permissions: studentKeys });
  assert.equal((await me(w.s1.token)).fees, false, "a student loses Fees at once");
  assert.equal((await api.get("/api/fees/invoices", { token: w.s1.token })).status, 403);
  assert.equal((await me(w.studentB.token)).fees, true, "another organization's students are untouched");

  await edit(w.adminA, "teacher", { reset: true });
  await edit(w.adminA, "student", { reset: true });
  assert.equal((await me(w.teacher1.token)).mcq, true);
  assert.equal((await me(w.s1.token)).fees, true);
  assert.equal((await listed(w.adminA, "student")).edited, false);
});
