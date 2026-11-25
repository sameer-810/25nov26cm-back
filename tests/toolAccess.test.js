const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let plain;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  plain = await createUser(api, w.adminC, { username: `plain${w.tag}`, firstName: "Plain", lastName: "Member", role: "employee" }, { tools: false });
});

after(async () => {
  if (server) await server.stop();
});

const status = async (promise) => (await promise).status;
const grant = (token, updates) => api.put("/api/tool-access", { token, body: { updates } });

describe("per-member tool access", () => {
  test("a member without access is refused by the CRM but always has Tickets; an admin is never refused", async () => {
    assert.equal(await status(api.get("/api/tickets", { token: plain.token })), 200);
    assert.equal(await status(api.get("/api/enquiries", { token: plain.token })), 403);
    assert.equal(await status(api.get("/api/tickets", { token: w.adminC })), 200);
    assert.equal(await status(api.get("/api/enquiries", { token: w.adminC })), 200);
    const me = (await api.get("/api/auth/me", { token: plain.token })).body;
    // The CRM is never a role default: it starts off until an admin ticks it. Tickets are compulsory.
    assert.equal(me.permissions.tickets, true);
    assert.equal(me.permissions.crm, false);
  });

  test("the admin opens one tool at a time, and the list shows it", async () => {
    const list = (await grant(w.adminC, [{ userId: plain.user._id, crm: true }])).body;
    const row = list.find((m) => m._id === plain.user._id);
    assert.ok(row.access.includes("crm") && !row.access.includes("tickets"), JSON.stringify(row.access));
    assert.ok(!list.some((m) => m.role === "org_admin"));
    assert.equal(await status(api.get("/api/enquiries", { token: plain.token })), 200);
    // An older client may still send a tickets flag; it changes nothing.
    await grant(w.adminC, [{ userId: plain.user._id, tickets: false, crm: false }]);
    assert.equal(await status(api.get("/api/tickets", { token: plain.token })), 200);
    assert.equal(await status(api.get("/api/enquiries", { token: plain.token })), 403);
  });

  test("only an admin changes access, and only inside their organization", async () => {
    assert.equal(await status(api.get("/api/tool-access", { token: w.manager.token })), 403);
    assert.equal(await status(grant(w.manager.token, [{ userId: plain.user._id, crm: true }])), 403);
    assert.equal(await status(grant(w.adminA, [{ userId: plain.user._id, crm: true }])), 400);
    assert.equal(await status(grant(w.adminC, [{ userId: "nope", crm: true }])), 400);
    assert.equal(await status(grant(w.adminC, [{ userId: plain.user._id }])), 400);
    assert.equal(await status(grant(w.adminC, [{ userId: plain.user._id, crm: "yes" }])), 400);
    assert.equal(await status(api.get("/api/enquiries", { token: plain.token })), 403);
  });
});
