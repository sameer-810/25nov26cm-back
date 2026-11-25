const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

const base = (orgId) => `/api/organizations/${orgId}/admins`;
const signIn = (username, password) => api.post("/api/auth/login", { body: { username, password } });
const users = () => mongoose.connection.collection("users");

describe("Super Admin manages organization admins", () => {
  let created;

  test("lists only that organization's admins, without passwords", async () => {
    const res = await api.get(base(w.C.organization._id), { token: w.superToken });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.organization.name, w.C.organization.name);
    assert.deepEqual(res.body.admins.map((a) => a.username), [`admc${w.tag}`]);
    assert.ok(res.body.admins.every((a) => a.password === undefined && a.tokenVersion === undefined));
  });

  test("creates an admin who can sign in", async () => {
    const body = { firstName: "Second", lastName: "Admin", username: `adm2${w.tag}`, email: `adm2${w.tag}@example.test`, password: "Second#2026a" };
    assert.equal((await api.post(base(w.C.organization._id), { token: w.superToken, body: { ...body, password: "" } })).status, 400, "a password is required");
    const res = await api.post(base(w.C.organization._id), { token: w.superToken, body });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    created = res.body;
    assert.equal(created.organizationId, w.C.organization._id);
    const stored = await users().findOne({ _id: new mongoose.Types.ObjectId(created._id) });
    assert.equal(stored.role, "org_admin");
    assert.notEqual(stored.password, body.password, "stored hashed");
    assert.match(stored.password, /^\$2[aby]\$/);
    assert.equal((await signIn(body.username, body.password)).status, 200);
    const dup = await api.post(base(w.C.organization._id), { token: w.superToken, body: { ...body, email: `x${w.tag}@example.test` } });
    assert.equal(dup.status, 400, "usernames stay unique");
  });

  test("changes the username: the new one signs in, the old one doesn't, the ID stays", async () => {
    const clash = await api.put(`${base(w.C.organization._id)}/${created._id}`, { token: w.superToken, body: { username: `admc${w.tag}` } });
    assert.equal(clash.status, 409);
    const res = await api.put(`${base(w.C.organization._id)}/${created._id}`, { token: w.superToken, body: { username: `Renamed${w.tag}` } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body._id, created._id);
    assert.equal(res.body.username, `renamed${w.tag}`);
    assert.equal((await signIn(`renamed${w.tag}`, "Second#2026a")).status, 200);
    assert.notEqual((await signIn(`adm2${w.tag}`, "Second#2026a")).status, 200);
  });

  test("sets or resets the password and signs the admin out", async () => {
    const session = (await signIn(`renamed${w.tag}`, "Second#2026a")).body.token;
    assert.equal((await api.get("/api/auth/me", { token: session })).status, 200);
    assert.equal((await api.post(`${base(w.C.organization._id)}/${created._id}/password`, { token: w.superToken, body: { password: "short" } })).status, 400);

    const set = await api.post(`${base(w.C.organization._id)}/${created._id}/password`, { token: w.superToken, body: { password: "Changed#2026b" } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.tempPassword, undefined, "a chosen password is never echoed");
    assert.equal((await signIn(`renamed${w.tag}`, "Second#2026a")).status, 401, "the old password stops working");
    assert.equal((await signIn(`renamed${w.tag}`, "Changed#2026b")).status, 200);
    assert.equal((await api.get("/api/auth/me", { token: session })).status, 401, "old sessions are signed out");

    const reset = await api.post(`${base(w.C.organization._id)}/${created._id}/password`, { token: w.superToken, body: {} });
    assert.equal(reset.status, 200);
    assert.ok(reset.body.tempPassword, "a generated password is shown once");
    const login = await signIn(`renamed${w.tag}`, reset.body.tempPassword);
    assert.equal(login.status, 200);
    assert.equal(login.body.user.mustChangePassword, true);
  });

  test("deactivates and deletes, but never the last active admin", async () => {
    const original = (await api.get(base(w.C.organization._id), { token: w.superToken })).body.admins.find((a) => a.username === `admc${w.tag}`);
    const off = await api.put(`${base(w.C.organization._id)}/${created._id}`, { token: w.superToken, body: { isActive: false } });
    assert.equal(off.status, 200);
    assert.equal(off.body.isActive, false);
    const lastOne = await api.put(`${base(w.C.organization._id)}/${original._id}`, { token: w.superToken, body: { isActive: false } });
    assert.equal(lastOne.status, 400, "the only active admin stays active");
    assert.equal((await api.del(`${base(w.C.organization._id)}/${original._id}`, { token: w.superToken })).status, 400);

    assert.equal((await api.put(`${base(w.C.organization._id)}/${created._id}`, { token: w.superToken, body: { isActive: true } })).status, 200);
    const del = await api.del(`${base(w.C.organization._id)}/${created._id}`, { token: w.superToken });
    assert.equal(del.status, 200);
    assert.equal(await users().countDocuments({ _id: new mongoose.Types.ObjectId(created._id) }), 0);
    assert.equal(await users().countDocuments({ organizationId: new mongoose.Types.ObjectId(w.C.organization._id), role: "employee" }), 2, "members untouched");
  });
});

describe("isolation", () => {
  test("only the Super Admin, and only that organization's admins", async () => {
    for (const token of [w.adminC, w.manager.token, w.e1.token]) {
      assert.equal((await api.get(base(w.C.organization._id), { token })).status, 403);
      assert.equal((await api.post(base(w.C.organization._id), { token, body: { username: "x" } })).status, 403);
    }
    // An admin of A can't be reached through organization C, and a member is never treated as an admin.
    const adminA = (await api.get(base(w.A.organization._id), { token: w.superToken })).body.admins[0];
    assert.equal((await api.put(`${base(w.C.organization._id)}/${adminA._id}`, { token: w.superToken, body: { username: `hijack${w.tag}` } })).status, 404);
    assert.equal((await api.post(`${base(w.C.organization._id)}/${w.e1.user._id}/password`, { token: w.superToken, body: {} })).status, 404);
    assert.equal((await api.get(base(new mongoose.Types.ObjectId()), { token: w.superToken })).status, 404);
  });
});
