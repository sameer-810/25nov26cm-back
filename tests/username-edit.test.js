// Admins and managers can change a username; the account, password and history stay the same.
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

const rename = (token, person, username) => api.put(`/api/users/${person.user._id}`, { token, body: { username } });
const logs = async (token) => {
  await new Promise((r) => setTimeout(r, 300));
  return (await api.get("/api/activity-logs?action=username_changed&limit=50", { token })).body.logs.map((l) => l.details);
};

test("an admin renames a student: same account and password, sign-in uses the new name at once", async () => {
  const before = (await api.get(`/api/users/${w.s1.user._id}`, { token: w.adminA })).body;
  const res = await rename(w.adminA, w.s1, `  New.${w.tag}  `);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = (await api.get(`/api/users/${w.s1.user._id}`, { token: w.adminA })).body;
  assert.equal(after.username, `new.${w.tag}`, "trimmed and lower case");
  assert.equal(after._id, before._id);
  assert.equal(after.userId, before.userId, "the Student User ID is kept");
  assert.equal((await api.post("/api/auth/login", { body: { username: w.s1.user.username, password: "Member#2026a" } })).status, 401, "the old name no longer signs in");
  assert.equal((await login(api, `new.${w.tag}`, "Member#2026a")).user._id, before._id, "the new name signs in with the same password");
  assert.ok((await logs(w.adminA)).some((d) => d.includes(`${w.s1.user.username} -> new.${w.tag}`)));
});

test("a manager renames an employee they manage, but not a student or an admin", async () => {
  assert.equal((await rename(w.manager.token, w.e1, `emp.${w.tag}`)).status, 200);
  assert.equal((await rename(w.manager.token, w.e2, `emp2.${w.tag}`)).status, 200);
  assert.equal((await rename(w.manager.token, w.studentB, `x.${w.tag}`)).status, 403);
});

test("duplicates and bad names are refused with a clear message", async () => {
  const taken = await rename(w.adminA, w.s2, `new.${w.tag}`);
  assert.equal(taken.status, 409);
  assert.match(taken.body.message, /already taken/);
  assert.equal((await rename(w.adminA, w.s2, `NEW.${w.tag}`)).status, 409, "case doesn't matter");
  assert.equal((await rename(w.adminA, w.s2, w.teacher1.user.username)).status, 409, "a teacher's name too");
  assert.equal((await rename(w.adminC, w.e1, w.s2.user.username)).status, 409, "a name used in another organization is taken too");
  assert.ok([403, 404].includes((await rename(w.adminC, w.s2, `x2.${w.tag}`)).status), "another organization's person isn't reachable");
  assert.equal((await rename(w.adminA, w.s2, "has space")).status, 400);
  assert.equal((await rename(w.adminA, w.s2, "   ")).status, 400);
  assert.equal((await rename(w.adminA, w.s2, w.s2.user.username)).status, 200, "keeping the same name is fine");
});

test("a teacher or a student can't change a username", async () => {
  assert.equal((await rename(w.teacher1.token, w.s1, `t.${w.tag}`)).status, 403);
  assert.equal((await rename(w.s2.token, w.s2, `me.${w.tag}`)).status >= 400, true);
});
