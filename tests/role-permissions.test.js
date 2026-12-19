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

const me = async (person) => (await api.get("/api/auth/me", { token: person.token })).body.permissions;
const editUser = (token, person, body) => api.put(`/api/users/${person.user._id}`, { token, body });
const createRole = async (token, roleName, permissions) => {
  const res = await api.post("/api/roles", { token, body: { roleName, permissions } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body._id;
};
const teamTime = (person) => api.get("/api/timetracking/org", { token: person.token });

describe("roles that grant permissions", () => {
  let timeLead;
  let sales;

  test("a role's permissions reach the people holding it, and nobody else", async () => {
    timeLead = await createRole(w.adminC, `Time Lead ${w.tag}`, ["teamTimeTracking"]);
    assert.equal((await teamTime(w.e1)).status, 403);

    const res = await editUser(w.adminC, w.e1, { roleIds: [timeLead] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await teamTime(w.e1)).status, 200, "the role grant is enforced by the API");
    assert.equal((await teamTime(w.e2)).status, 403, "other members are unaffected");
    const perms = await me(w.e1);
    assert.equal(perms.teamTimeTracking, true);
    assert.equal(perms.attendance, true, "system-role defaults stay");
  });

  test("several roles combine, and a role lacking a permission never cancels another's grant", async () => {
    sales = await createRole(w.adminC, `Sales ${w.tag}`, ["crm"]);
    assert.equal((await editUser(w.adminC, w.e1, { roleIds: [timeLead, sales] })).status, 200);
    const perms = await me(w.e1);
    assert.equal(perms.teamTimeTracking, true);
    assert.equal(perms.crm, true);
    assert.equal(perms.sales, true, "a feature brings its module");
  });

  test("an individual Deny beats every role, and an individual Allow adds to them", async () => {
    const res = await editUser(w.adminC, w.e1, { permissionOverrides: { allow: ["performanceReports"], deny: ["teamTimeTracking"] } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await teamTime(w.e1)).status, 403);
    const perms = await me(w.e1);
    assert.equal(perms.performanceReports, true);
    assert.equal(perms.crm, true);
  });

  test("editing a role updates every holder at once and keeps their own exceptions", async () => {
    const res = await api.put(`/api/roles/${sales}`, { token: w.adminC, body: { permissions: ["crm", "crmTransfer"] } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const perms = await me(w.e1);
    assert.equal(perms.crmTransfer, true, "the new role permission arrived");
    assert.equal(perms.teamTimeTracking, false, "the personal Deny survived the role edit");
    assert.equal(perms.performanceReports, true, "the personal Allow survived the role edit");
    assert.equal((await me(w.e2)).crmTransfer, false);
  });

  test("Reset to Role Defaults drops the exceptions", async () => {
    assert.equal((await editUser(w.adminC, w.e1, { resetPermissions: true })).status, 200);
    assert.equal((await teamTime(w.e1)).status, 200);
    assert.equal((await me(w.e1)).performanceReports, false);
  });

  test("a role only counts for system roles that may hold the permission", async () => {
    // Team Reports is for managers and teachers; an employee holding the role still doesn't get it.
    const reports = await createRole(w.adminC, `Reports ${w.tag}`, ["teamReports"]);
    assert.equal((await editUser(w.adminC, w.e2, { roleIds: [reports] })).status, 200);
    assert.equal((await me(w.e2)).teamReports, false);
    assert.equal((await editUser(w.adminC, w.e2, { roleIds: [] })).status, 200);
    assert.equal((await api.del(`/api/roles/${reports}`, { token: w.adminC })).status, 200);
  });

  test("a person's earlier switches survive being given a role", async () => {
    const off = await api.put(`/api/tool-access/permissions/${w.e2.user._id}`, { token: w.adminC, body: { permissions: { attendance: false } } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await editUser(w.adminC, w.e2, { roleIds: [timeLead] })).status, 200);
    const perms = await me(w.e2);
    assert.equal(perms.attendance, false, "the earlier switch-off is kept as a Deny");
    assert.equal(perms.teamTimeTracking, true);
    const detail = await api.get(`/api/tool-access/permissions/${w.e2.user._id}`, { token: w.adminC });
    const byKey = Object.fromEntries(detail.body.permissions.map((p) => [p.key, p]));
    assert.equal(byKey.teamTimeTracking.inherited, true);
    assert.deepEqual(detail.body.overrides.deny, ["attendance"]);
  });

  test("removing a role from someone takes its permissions away", async () => {
    assert.equal((await editUser(w.adminC, w.e2, { roleIds: [] })).status, 200);
    assert.equal((await teamTime(w.e2)).status, 403);
  });

  test("a role still held can't be deleted; once unassigned it can", async () => {
    const held = await api.del(`/api/roles/${sales}`, { token: w.adminC });
    assert.equal(held.status, 409, JSON.stringify(held.body));
    assert.equal((await editUser(w.adminC, w.e1, { roleIds: [timeLead] })).status, 200);
    assert.equal((await api.del(`/api/roles/${sales}`, { token: w.adminC })).status, 200);
    assert.equal((await me(w.e1)).crm, false);
  });

  test("only admins assign roles, and only their own organization's roles", async () => {
    const byManager = await editUser(w.manager.token, w.e1, { roleIds: [] });
    assert.equal(byManager.status, 403, JSON.stringify(byManager.body));
    const crossOrg = await editUser(w.adminA, w.teacher1, { roleIds: [timeLead] });
    assert.equal(crossOrg.status, 400, JSON.stringify(crossOrg.body));
    const badKey = await api.post("/api/roles", { token: w.adminC, body: { roleName: `Bad ${w.tag}`, permissions: ["nope"] } });
    assert.equal(badKey.status, 400);
  });

  test("role and assignment changes are audited", async () => {
    const logs = await api.get("/api/activity-logs?limit=100", { token: w.adminC });
    const actions = new Set((logs.body.logs || logs.body).map((l) => l.action));
    for (const action of ["role_created", "role_updated", "role_deleted", "roles_updated"]) assert.ok(actions.has(action), `${action} logged`);
  });

  test("the builder catalog lists the organization's permissions with who can hold them", async () => {
    const res = await api.get("/api/roles/catalog", { token: w.adminC });
    assert.equal(res.status, 200);
    const byKey = Object.fromEntries(res.body.map((p) => [p.key, p]));
    assert.ok(byKey.workforce.isModule);
    assert.deepEqual(byKey.teamReports.roles, ["manager"]);
    assert.equal(byKey.mcq, undefined, "academy-only permissions aren't offered to a company");
  });
});

describe("a custom role made without a base role", () => {
  test("can be someone's main role on its own: it works as a Member, with no extra role needed", async () => {
    const intern = await createRole(w.adminC, `Intern ${w.tag}`, ["attendance"]);

    const added = await api.post("/api/users", {
      token: w.adminC,
      body: { username: `intern${w.tag}`, email: `intern${w.tag}@example.test`, firstName: "In", lastName: "Tern", roleId: intern, password: "Intern#2026a", mustChangePassword: false },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.user.role, "member");
    assert.equal(String(added.body.user.roleId?._id || added.body.user.roleId), String(intern));

    const edited = await editUser(w.adminC, w.e2, { roleId: intern, roleIds: [] });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal((edited.body.user || edited.body).role, "member");
    assert.equal((await me(w.e2)).attendance, true, "the role's own permissions apply on top of Member");
  });
});
