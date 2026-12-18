// Role cleanup: the admin sees everyone outside Admin, Teacher and Student, moves each person to a
// role they choose, removes unused custom roles, then limits new assignments to the three roles.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser, login } = require("./helpers");

let server;
let api;
let w;
let member;
let manager;
let payroll;
let internship;

const PASSWORD = "Member#2026a";
const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const state = () => ok(api.get("/api/roles/cleanup", { token: w.adminA }));
const move = (person, body) => api.put(`/api/users/${person.user._id}`, { token: w.adminA, body: { roleId: null, roleIds: [], extraRoles: [], ...body } });
const logs = async (action) => {
  await new Promise((r) => setTimeout(r, 300));
  return (await ok(api.get(`/api/activity-logs?action=${action}&limit=50`, { token: w.adminA }))).logs.map((l) => l.details);
};

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  member = await createUser(api, w.adminA, { username: `rm${w.tag}`, firstName: "Mem", lastName: "Ber", role: "member" });
  manager = await createUser(api, w.adminA, { username: `rg${w.tag}`, firstName: "Man", lastName: "Ager", role: "manager" });
  payroll = await ok(api.post("/api/roles", { token: w.adminA, body: { roleName: `Payroll ${w.tag}`, permissions: ["attendance"] } }), 201);
  internship = await ok(api.post("/api/roles", { token: w.adminA, body: { roleName: `Internship ${w.tag}`, permissions: [] } }), 201);
  await ok(api.put(`/api/users/${w.teacher2.user._id}`, { token: w.adminA, body: { roleIds: [payroll._id] } }));
});

after(async () => {
  if (server) await server.stop();
});

describe("role cleanup", () => {
  test("lists the people and custom roles to clean up, for this organization only", async () => {
    assert.equal((await api.get("/api/roles/cleanup", { token: w.teacher1.token })).status, 403);
    const s = await state();
    assert.deepEqual(s.coreRoles, ["org_admin", "teacher", "student"]);
    assert.equal(s.coreRolesOnly, false);
    const byUser = new Map(s.people.map((p) => [p.username, p]));
    assert.equal(byUser.get(member.user.username).role, "member");
    assert.equal(byUser.get(manager.user.username).role, "manager");
    assert.deepEqual(byUser.get(w.teacher2.user.username).customRoles, [payroll.roleName]);
    assert.ok(!byUser.has(w.teacher1.user.username), "a plain teacher has nothing to clean up");
    assert.ok(!s.people.some((p) => p.username === w.manager.user.username), "another organization's manager is never listed");
    assert.deepEqual(s.roles.map((r) => [r.roleName, r.holders]).sort(), [[internship.roleName, 0], [payroll.roleName, 1]].sort());
  });

  test("the limit can't be switched on while anyone is left", async () => {
    const res = await api.put("/api/roles/cleanup/lock", { token: w.adminA, body: { on: true } });
    assert.equal(res.status, 409);
    assert.equal(res.body.remaining, 3);
  });

  test("a role still held can't be deleted, and staff can't become students", async () => {
    assert.equal((await api.del(`/api/roles/${payroll._id}`, { token: w.adminA })).status, 409);
    assert.equal((await move(member, { role: "student" })).status, 400);
  });

  test("each person moves to the role the admin chose, keeps signing in, and the old role is logged", async () => {
    await ok(move(member, { role: "teacher" }));
    await ok(move(manager, { role: "org_admin" }));
    await ok(move(w.teacher2, { role: "teacher" }));
    const me = await ok(api.get("/api/auth/me", { token: (await login(api, member.user.username, PASSWORD)).token }));
    assert.equal(me.role, "teacher");
    assert.equal((await login(api, manager.user.username, PASSWORD)).user.role, "org_admin");
    assert.equal((await api.get("/api/students", { token: w.teacher2.token })).status, 200, "an existing session keeps working");
    const changed = await logs("role_changed");
    assert.ok(changed.some((d) => d.includes(`${member.user.username}: role: teacher (was member)`)), changed.join(" | "));
    assert.ok(changed.some((d) => d.includes(`${manager.user.username}: role: org_admin (was manager)`)));
    assert.ok((await logs("roles_updated")).some((d) => d.includes(`custom roles: none (was ${payroll._id})`)));
    const s = await state();
    assert.equal(s.people.length, 0);
    assert.ok(s.roles.every((r) => r.holders === 0));
  });

  test("unused custom roles are deleted, with their permissions kept in the log", async () => {
    await ok(api.del(`/api/roles/${payroll._id}`, { token: w.adminA }));
    await ok(api.del(`/api/roles/${internship._id}`, { token: w.adminA }));
    assert.ok((await logs("role_deleted")).some((d) => d.startsWith(`${payroll.roleName}: `) && d.includes("attendance")));
  });

  test("once limited, only Admin, Teacher and Student can be given; other organizations are unaffected", async () => {
    assert.equal((await ok(api.put("/api/roles/cleanup/lock", { token: w.adminA, body: { on: true } }))).coreRolesOnly, true);
    const roles = (await ok(api.get("/api/roles", { token: w.adminA }))).filter((r) => r.isSystem).map((r) => r.roleName);
    assert.deepEqual(roles.sort(), ["org_admin", "student", "teacher"]);
    const add = (role, n) => api.post("/api/users", { token: w.adminA, body: { username: `lim${n}${w.tag}`, email: `lim${n}${w.tag}@example.test`, firstName: "L", lastName: "M", role, password: PASSWORD, mustChangePassword: false } });
    for (const [i, role] of ["member", "manager", "employee"].entries()) {
      const res = await add(role, i);
      assert.equal(res.status, 400, `${role}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.message, /Only Admin, Teacher and Student/);
    }
    assert.equal((await add("teacher", 9)).status, 201);
    assert.equal((await move(w.teacher1, { extraRoles: ["manager"] })).status, 400);
    assert.equal((await api.post("/api/roles", { token: w.adminA, body: { roleName: `Late ${w.tag}`, permissions: [] } })).status, 400);
    assert.equal((await api.post("/api/users", { token: w.adminC, body: { username: `cemp${w.tag}`, email: `cemp${w.tag}@example.test`, firstName: "C", lastName: "E", role: "employee", password: PASSWORD } })).status, 201);
  });

  test("the limit can be undone", async () => {
    await ok(api.put("/api/roles/cleanup/lock", { token: w.adminA, body: { on: false } }));
    assert.ok((await ok(api.get("/api/roles", { token: w.adminA }))).some((r) => r.roleName === "manager"));
    assert.ok((await logs("roles_limited")).length && (await logs("roles_unlimited")).length);
  });
});
