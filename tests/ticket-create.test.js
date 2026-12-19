// Raising tickets with categories, priorities, assignees and attachments, in an organization on the
// shared database (A) and one on its own database (B). Another organization's records are refused.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, addRequesters, createUser, hasCloudinary } = require("./helpers");
const { encrypt } = require("../utils/leads");

let server;
let api;
let w;
let teacherB;

async function withDb(uri, fn) {
  const conn = await mongoose.createConnection(uri).asPromise();
  try {
    return await fn(conn.db);
  } finally {
    await conn.close();
  }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const meta = async (token) => (await api.get("/api/tickets/meta", { token })).body;
const raise = (token, { files = [], ...fields } = {}) => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ subject: "Printer", description: "It is broken", ...fields })) form.append(k, v);
  for (const f of files) form.append("files", new Blob([f], { type: "image/png" }), "shot.png");
  return api.post("/api/tickets", { token, form });
};
const created = async (promise) => {
  const res = await promise;
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};
const categoryNamed = async (token, name) => (await meta(token)).categories.find((c) => c.name === name);

before(async () => {
  server = await startServer({ TENANT_ROUTE_TTL_MS: "300" });
  api = makeClient(server.baseUrl);
  w = await addRequesters(api, await buildWorld(api));
  teacherB = await createUser(api, w.adminB, { username: `tb${w.tag}`, firstName: "Tea", lastName: "Bee", role: "teacher" });
  await meta(w.adminA);
  await meta(w.adminB);
  // Organization B moves to its own database, the way the move leaves it.
  const own = server.extraDatabaseUri();
  const orgId = new mongoose.Types.ObjectId(w.B.organization._id);
  await withDb(server.uri, async (shared) => withDb(own.uri, async (target) => {
    for (const { name } of await shared.listCollections().toArray()) {
      if (name === "organizations" || name.startsWith("system.")) continue;
      const docs = await shared.collection(name).find({ organizationId: orgId }).toArray();
      if (docs.length) await target.collection(name).insertMany(docs);
    }
    await shared.collection("organizations").updateOne({ _id: orgId }, { $set: { "database.mode": "dedicated", "database.uri": encrypt({ uri: own.uri }), "database.activatedAt": new Date() } });
  }));
  await new Promise((r) => setTimeout(r, 800));
});

after(async () => {
  if (server) await server.stop();
});

const orgs = () => [
  { label: "shared database", admin: w.adminA, requester: w.r1.token, staff: w.teacher1 },
  { label: "own database", admin: w.adminB, requester: w.rB.token, staff: teacherB },
];

describe("raising a ticket", () => {
  test("every listed category is accepted, for an admin and a non-admin requester", async () => {
    for (const org of orgs()) {
      const { categories } = await meta(org.admin);
      assert.ok(categories.some((c) => c.name === "Other"), org.label);
      for (const c of categories) {
        const ticket = await created(raise(org.admin, { categoryId: c._id }));
        assert.equal(String(ticket.categoryId?._id || ticket.categoryId), c._id, `${org.label} ${c.name}`);
      }
      const other = await categoryNamed(org.requester, "Other");
      await created(raise(org.requester, { categoryId: other._id }));
    }
  });

  test("urgent and normal priority, with and without an assignee", async () => {
    for (const org of orgs()) {
      const other = await categoryNamed(org.admin, "Other");
      const urgent = await created(raise(org.admin, { categoryId: other._id, priority: "urgent", agentId: org.staff.user._id }));
      assert.equal(urgent.priority, "urgent", org.label);
      assert.equal(String(urgent.agentId?._id || urgent.agentId), String(org.staff.user._id), org.label);
      const normal = await created(raise(org.admin, { categoryId: other._id, priority: "medium" }));
      assert.equal(normal.priority, "medium", org.label);
    }
  });

  test("with an attachment", { skip: !hasCloudinary() }, async () => {
    for (const org of orgs()) {
      const other = await categoryNamed(org.admin, "Other");
      const ticket = await created(raise(org.admin, { categoryId: other._id, files: [PNG] }));
      const detail = (await api.get(`/api/tickets/${ticket._id}`, { token: org.admin })).body;
      const made = detail.events.find((e) => e.kind === "created");
      assert.equal(made.attachments.length, 1, org.label);
      assert.equal((await api.get(`/api/tickets/${ticket._id}/attachments/${made.attachments[0]._id}`, { token: org.admin })).status, 200, org.label);
    }
  });

  test("another organization's category or person is refused", async () => {
    const otherA = await categoryNamed(w.adminA, "Other");
    const otherB = await categoryNamed(w.adminB, "Other");
    assert.notEqual(otherA._id, otherB._id);
    const wrongCategory = await raise(w.adminA, { categoryId: otherB._id });
    assert.equal(wrongCategory.status, 400);
    assert.match(wrongCategory.body.message, /Category must belong to your organization/);
    assert.equal((await raise(w.adminB, { categoryId: otherA._id })).status, 400);
    const wrongAssignee = await raise(w.adminA, { agentId: teacherB.user._id });
    assert.equal(wrongAssignee.status, 400);
    assert.match(wrongAssignee.body.message, /Assignee must belong to your organization/);
    assert.equal((await raise(w.adminB, { agentId: w.teacher1.user._id })).status, 400);
  });
});
