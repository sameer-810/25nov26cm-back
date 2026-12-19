// An organization with its own database: settings, routing, isolation and sign-in.
// The "own" database is a second throwaway trackback_test_* database, dropped in stop().
// Phase 4 adds the real migration; here the move is done by copying the records directly.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, login, hasCloudinary, TEST_DB_PREFIX } = require("./helpers");

let server;
let api;
let w;
let own; // { uri, dbName }

before(async () => {
  server = await startServer({ TENANT_ROUTE_TTL_MS: "300" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  own = server.extraDatabaseUri();
});

after(async () => {
  if (server) await server.stop();
});

const settle = () => new Promise((r) => setTimeout(r, 700));
const db = (uri) => mongoose.createConnection(uri).asPromise();

async function withDb(uri, fn) {
  const conn = await db(uri);
  try {
    return await fn(conn.db);
  } finally {
    await conn.close();
  }
}

// What Phase 4's migration does, minus verification: every record of organization B is copied.
async function moveB() {
  const orgId = new mongoose.Types.ObjectId(w.B.organization._id);
  await withDb(server.uri, async (shared) => withDb(own.uri, async (target) => {
    for (const { name } of await shared.listCollections().toArray()) {
      if (name === "organizations" || name.startsWith("system.")) continue;
      const docs = await shared.collection(name).find({ organizationId: orgId }).toArray();
      if (docs.length) await target.collection(name).insertMany(docs);
    }
    await shared.collection("organizations").updateOne({ _id: orgId }, { $set: { "database.mode": "dedicated", "database.activatedAt": new Date() } });
  }));
  await settle();
}

describe("own database settings", () => {
  test("only a working, public, separate database is accepted, and the address never comes back", async () => {
    const put = (uri, token = w.adminB) => api.put("/api/tenant-database", { token, body: { uri } });
    assert.equal((await put("not a url")).status, 400);
    assert.equal((await put("http://example.com/db")).status, 400);
    assert.equal((await put("mongodb://127.0.0.1:27017/acme")).status, 400);
    assert.equal((await put("mongodb://10.1.2.3:27017/acme")).status, 400);
    const noDb = new URL(own.uri);
    noDb.pathname = "/";
    assert.equal((await put(noDb.toString())).status, 400);
    assert.match((await put(server.uri)).body.message, /shared database/);
    assert.equal((await put(own.uri, w.studentB.token)).status, 403);

    const saved = await put(own.uri);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.configured, true);
    assert.equal(saved.body.mode, "shared");
    assert.ok(saved.body.uriHint.endsWith(own.dbName));
    const password = new URL(own.uri).password;
    for (const body of [saved.body, (await api.get("/api/tenant-database", { token: w.adminB })).body, (await api.get("/api/auth/me", { token: w.adminB })).body]) {
      const text = JSON.stringify(body);
      assert.ok(!text.includes(own.uri) && (!password || !text.includes(password)), "the address must not be returned");
    }
    const tested = await api.post("/api/tenant-database/test", { token: w.adminB, body: {} });
    assert.equal(tested.status, 200, JSON.stringify(tested.body));
    assert.equal(tested.body.ok, true);
  });
});

describe("after organization B moves to its own database", () => {
  let codeB;
  let fresh;

  before(async () => {
    codeB = (await api.get("/api/tenant-database", { token: w.adminB })).body.organizationCode;
    await moveB();
  });

  test("its people keep working, and new records are written to its own database only", async () => {
    const list = await api.get("/api/users", { token: w.adminB });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(list.body.some((u) => u._id === w.studentB.user._id));

    const res = await api.post("/api/users", { token: w.adminB, body: { username: `own${w.tag}`, email: `own${w.tag}@example.test`, firstName: "Own", lastName: "Db", role: "member", password: "Passw0rd#12", mustChangePassword: false } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    fresh = res.body.user;
    const id = new mongoose.Types.ObjectId(fresh._id);
    assert.equal(await withDb(own.uri, (d) => d.collection("users").countDocuments({ _id: id })), 1);
    assert.equal(await withDb(server.uri, (d) => d.collection("users").countDocuments({ _id: id })), 0);
    assert.equal((await api.get("/api/tenant-database", { token: w.adminB })).body.mode, "dedicated");
  });

  test("a student sheet imports into its own database, with User IDs numbered from Settings", async () => {
    // Numbering reads the organization (shared database) while the import's transaction runs in its own.
    const rows = [{ row: 2, username: `sheet${w.tag}`, password: "Akbar@1234", name: "Sheet Student", totalFees: "6000", received: "3000", joiningDate: "2026-01-01" }];
    const res = await api.post("/api/users/import-students", { token: w.adminB, body: { dryRun: false, fileName: "own.xlsx", rows } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 1);
    assert.equal(res.body.invoices, 1);
    const student = await withDb(own.uri, (d) => d.collection("users").findOne({ username: `sheet${w.tag}` }));
    assert.ok(student?.userId, "a User ID was assigned");
    assert.equal(await withDb(server.uri, (d) => d.collection("users").countDocuments({ username: `sheet${w.tag}` })), 0);
  });

  test("another organization can't see it, and organization A is unaffected", async () => {
    assert.notEqual((await api.get(`/api/users/${fresh._id}`, { token: w.adminA })).status, 200);
    const listA = await api.get("/api/users", { token: w.adminA });
    assert.equal(listA.status, 200);
    assert.ok(!listA.body.some((u) => String(u.organizationId?._id || u.organizationId) === w.B.organization._id));
  });

  test("its people sign in with or without the organisation code, and their organization still loads", async () => {
    const plain = await api.post("/api/auth/login", { body: { username: `own${w.tag}`, password: "Passw0rd#12" } });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    const me = await api.get("/api/auth/me", { token: plain.body.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.organizationId.name, w.B.organization.name);
    assert.ok(codeB);
    assert.equal((await api.post("/api/auth/login", { body: { username: `own${w.tag}`, password: "Passw0rd#12", organizationCode: codeB } })).status, 200);
    assert.equal((await api.post("/api/auth/login", { body: { username: `own${w.tag}`, password: "Passw0rd#12", organizationCode: "nope-0000" } })).status, 401);
    assert.equal((await login(api, `adma${w.tag}`, w.A.adminPassword)).user.username, `adma${w.tag}`);
  });

  test("a login name or email used in any database can't be reused in another", async () => {
    const dupName = await api.post("/api/users", { token: w.adminA, body: { username: `own${w.tag}`, email: `x${w.tag}@example.test`, firstName: "D", lastName: "U", role: "teacher", password: "Passw0rd#12" } });
    assert.equal(dupName.status, 400);
    const dupEmail = await api.post("/api/users", { token: w.adminA, body: { username: `x${w.tag}`, email: `OWN${w.tag}@example.test`, firstName: "D", lastName: "U", role: "teacher", password: "Passw0rd#12" } });
    assert.equal(dupEmail.status, 409);
  });

  test("an old token without its organization, or for the stale shared copy, is refused", async () => {
    if (!process.env.SESSION_SECRET) return;
    const old = jwt.sign({ userId: w.studentB.user._id, tv: 0 }, process.env.SESSION_SECRET, { algorithm: "HS256" });
    assert.equal((await api.get("/api/auth/me", { token: old })).status, 401);
    const wrongOrg = jwt.sign({ userId: w.studentB.user._id, tv: 0, oid: w.A.organization._id }, process.env.SESSION_SECRET, { algorithm: "HS256" });
    assert.equal((await api.get("/api/auth/me", { token: wrongOrg })).status, 401);
    assert.equal((await api.get("/api/auth/me", { token: w.studentB.token })).status, 200);
  });

  test("the superadmin sees and works in it", async () => {
    const orgs = await api.get("/api/organizations", { token: w.superToken });
    const b = orgs.body.find((o) => o._id === w.B.organization._id);
    assert.ok(b.userCount >= 3, JSON.stringify(b));
    const detail = await api.get(`/api/organizations/${w.B.organization._id}`, { token: w.superToken });
    assert.ok(detail.body.users.some((u) => u._id === fresh._id));
    const users = await api.get(`/api/users?organizationId=${w.B.organization._id}`, { token: w.superToken });
    assert.ok(users.body.some((u) => u._id === fresh._id));
    const imp = await api.post(`/api/auth/impersonate/${fresh._id}`, { token: w.superToken });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    assert.equal((await api.get("/api/auth/me", { token: imp.body.token })).body._id, fresh._id);
  });

  test("its address can't be changed or removed while it is in use", async () => {
    assert.equal((await api.put("/api/tenant-database", { token: w.adminB, body: { uri: own.uri } })).status, 409);
    assert.equal((await api.del("/api/tenant-database", { token: w.adminB })).status, 409);
    assert.ok(own.dbName.startsWith(TEST_DB_PREFIX));
  });
});

// File uploads finish outside the request's database context; they must still write to the own database.
describe("uploads in an organization with its own database", { skip: !hasCloudinary() && "Cloudinary credentials are not configured" }, () => {
  test("a document template uploaded by its admin is saved in its own database", async () => {
    const form = new FormData();
    form.append("templateFile", new Blob(["<p>{{name}}</p>"], { type: "text/html" }), "cert.html");
    form.append("title", "Own DB cert");
    form.append("documentType", "certificate");
    const res = await api.post("/api/document-templates", { token: w.adminB, form });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const id = new mongoose.Types.ObjectId(res.body._id);
    assert.equal(await withDb(own.uri, (d) => d.collection("documenttemplates").countDocuments({ _id: id })), 1);
    assert.equal(await withDb(server.uri, (d) => d.collection("documenttemplates").countDocuments({ _id: id })), 0);
    const list = await api.get("/api/document-templates", { token: w.adminB });
    assert.ok(list.body.some((t) => t._id === res.body._id));
  });
});
