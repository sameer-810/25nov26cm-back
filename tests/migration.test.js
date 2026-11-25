// Moving organization B to its own database and back, with live sync, verification, approval,
// activation and rollback. Both databases are throwaway trackback_test_* databases.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, login, TEST_DB_PREFIX } = require("./helpers");

let server;
let api;
let w;
let own;
let shared;
let ownConn;
let B;

before(async () => {
  server = await startServer({ TENANT_ROUTE_TTL_MS: "300" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  own = server.extraDatabaseUri();
  assert.ok(own.dbName.startsWith(TEST_DB_PREFIX) && server.dbName.startsWith(TEST_DB_PREFIX));
  shared = await mongoose.createConnection(server.uri).asPromise();
  ownConn = await mongoose.createConnection(own.uri).asPromise();
  B = new mongoose.Types.ObjectId(w.B.organization._id);
});

after(async () => {
  await shared?.close();
  await ownConn?.close();
  if (server) await server.stop();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = () => api.get("/api/tenant-migration", { token: w.adminB }).then((r) => r.body);
async function waitFor(predicate, label, ms = 90000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await status();
    if (predicate(last.migration)) return last;
    if (last.migration?.status === "failed") throw new Error(`migration failed: ${last.migration.error}`);
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last?.migration && { status: last.migration.status, v: last.migration.verification?.collections?.filter((c) => !c.ok) })}`);
}
const post = (path, body = {}) => api.post(`/api/tenant-migration/${path}`, { token: w.adminB, body });
const count = (conn, coll, filter) => conn.db.collection(coll).countDocuments(filter);

describe("moving to an own database", () => {
  let convB;
  let noteToDelete;

  test("nothing can start before the own database is saved and tested, and only an admin may", async () => {
    assert.equal((await post("preview")).status, 400);
    assert.equal((await api.post("/api/tenant-migration/preview", { token: w.studentB.token, body: {} })).status, 403);
    assert.equal((await api.get("/api/tenant-migration", { token: w.teacher1.token })).status, 403);
  });

  test("the preview lists every collection, its record count and the relationships", async () => {
    // A chat message is tied to B only through its conversation; A's must stay behind.
    convB = new mongoose.Types.ObjectId();
    await shared.db.collection("conversations").insertMany([
      { _id: convB, organizationId: B, participants: [], createdAt: new Date() },
      { _id: new mongoose.Types.ObjectId(), organizationId: new mongoose.Types.ObjectId(w.A.organization._id), participants: [] },
    ]);
    await shared.db.collection("messages").insertOne({ conversationId: convB, content: "hello", createdAt: new Date() });
    noteToDelete = (await shared.db.collection("notifications").insertOne({ organizationId: B, userId: new mongoose.Types.ObjectId(w.studentB.user._id), title: "x", message: "x" })).insertedId;

    assert.equal((await api.put("/api/tenant-database", { token: w.adminB, body: { uri: own.uri } })).status, 200);
    const res = await post("preview");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = res.body.migration;
    assert.equal(m.status, "previewed");
    const users = m.plan.find((p) => p.coll === "users");
    assert.equal(users.total, await count(shared, "users", { organizationId: B }));
    const messages = m.plan.find((p) => p.coll === "messages");
    assert.equal(messages.total, 1);
    assert.match(messages.scope, /conversationId->Conversation/);
    assert.ok(m.relationships.length > 20);
    assert.ok(m.totals.records >= 4);
    assert.equal(res.body.database.mode, "shared");
  });

  test("the copy runs with live sync: writes made meanwhile reach the own database", async () => {
    assert.equal((await post("start")).status, 200);
    assert.equal((await post("start")).status, 409); // no second migration
    // Writes while it copies and syncs.
    const created = await api.post("/api/users", { token: w.adminB, body: { username: `mig${w.tag}`, email: `mig${w.tag}@example.test`, firstName: "Mid", lastName: "Copy", role: "student", education: "X", password: "Passw0rd#12", mustChangePassword: false } });
    assert.equal(created.status, 201);
    await shared.db.collection("users").updateOne({ _id: new mongoose.Types.ObjectId(w.studentB.user._id) }, { $set: { lastName: "Renamed" } });
    await shared.db.collection("notifications").deleteOne({ _id: noteToDelete });

    const done = await waitFor((m) => m?.status === "verified", "verified");
    assert.equal(done.migration.verification.ok, true);
    await sleep(1500);
    assert.equal(await count(ownConn, "users", { _id: new mongoose.Types.ObjectId(created.body.user._id) }), 1);
    assert.equal((await ownConn.db.collection("users").findOne({ _id: new mongoose.Types.ObjectId(w.studentB.user._id) })).lastName, "Renamed");
    assert.equal(await count(ownConn, "notifications", { _id: noteToDelete }), 0);
    assert.equal(await count(ownConn, "messages", {}), 1);
    assert.equal(await count(ownConn, "conversations", { organizationId: { $ne: B } }), 0);
    assert.equal(await count(ownConn, "users", { organizationId: { $ne: B } }), 0);
    const indexes = (await ownConn.db.collection("users").indexes()).map((i) => i.name);
    assert.ok(indexes.includes("unique_member_code_per_org"), indexes.join());
    // Still on the shared database until approval.
    assert.equal((await api.get("/api/tenant-database", { token: w.adminB })).body.mode, "shared");
  });

  test("verification catches a damaged copy, and approval needs a clean verification and the name", async () => {
    const victim = await ownConn.db.collection("users").findOne({ _id: new mongoose.Types.ObjectId(w.studentB.user._id) });
    await ownConn.db.collection("users").deleteOne({ _id: victim._id });
    const bad = await post("verify");
    assert.equal(bad.status, 200);
    assert.equal(bad.body.migration.verification.ok, false);
    assert.ok(bad.body.migration.verification.collections.find((c) => c.coll === "users").problems.some((p) => /missing/.test(p)));
    assert.equal((await post("approve", { confirm: w.B.organization.name })).status, 409);
    await ownConn.db.collection("users").insertOne(victim);
    assert.equal((await post("verify")).body.migration.status, "verified");
    assert.equal((await post("approve", { confirm: "wrong name" })).status, 400);
  });

  test("after approval the organization runs on its own database; the shared records stay", async () => {
    const sharedUsersBefore = await count(shared, "users", { organizationId: B });
    const ok = await post("approve", { confirm: w.B.organization.name });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await waitFor((m) => m?.status === "activated", "activated");
    assert.equal((await api.get("/api/tenant-database", { token: w.adminB })).body.mode, "dedicated");
    assert.equal(await count(shared, "users", { organizationId: B }), sharedUsersBefore); // never deleted

    const res = await api.post("/api/users", { token: w.adminB, body: { username: `after${w.tag}`, email: `after${w.tag}@example.test`, firstName: "After", lastName: "Switch", role: "teacher", password: "Passw0rd#12", mustChangePassword: false } });
    assert.equal(res.status, 201);
    const id = new mongoose.Types.ObjectId(res.body.user._id);
    assert.equal(await count(ownConn, "users", { _id: id }), 1);
    assert.equal(await count(shared, "users", { _id: id }), 0);
    assert.equal((await login(api, `mig${w.tag}`, "Passw0rd#12")).user.username, `mig${w.tag}`);
  });

  test("rollback brings everything back, including what was written in the own database", async () => {
    assert.equal((await post("rollback", { confirm: "nope" })).status, 400);
    const res = await post("rollback", { confirm: w.B.organization.name });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await waitFor((m) => m?.direction === "toShared" && m.status === "activated", "rolled back");
    assert.equal((await api.get("/api/tenant-database", { token: w.adminB })).body.mode, "shared");
    assert.equal(await count(shared, "users", { username: `after${w.tag}` }), 1);
    const signedIn = await login(api, `after${w.tag}`, "Passw0rd#12");
    assert.equal((await api.get("/api/auth/me", { token: signedIn.token })).status, 200);
  });

  test("a migration can be cancelled, and the organization stays where it was", async () => {
    assert.equal((await post("preview")).status, 200); // the same own database may be used again
    assert.equal((await post("start")).status, 200);
    const cancelled = await post("cancel");
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.migration.status, "cancelled");
    assert.equal((await api.get("/api/tenant-database", { token: w.adminB })).body.mode, "shared");
    assert.equal((await post("cancel")).status, 409);
  });
});
