// Portal-only ticketing: the requester is always the signed-in person, every member has Tickets,
// the assignee list is live staff, email notifications follow Ticket Settings, and an organization
// with its own database keeps its tickets there.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, addRequesters, createUser, login } = require("./helpers");

let server;
let api;
let w;
let Ticket;
let TicketDelivery;
let User;

before(async () => {
  server = await startServer({ SMTP_HOST: "json", MAIL_FROM: "support@example.test", FRONTEND_URL: "https://portal.example.test", TENANT_ROUTE_TTL_MS: "300" });
  api = makeClient(server.baseUrl);
  w = await addRequesters(api, await buildWorld(api));
  await mongoose.connect(server.uri);
  Ticket = require("../models/Ticket");
  TicketDelivery = require("../models/TicketDelivery");
  User = require("../models/User");
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

async function ok(promise, status = 200) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
}

const raise = (token, fields = {}) => ok(api.post("/api/tickets", { token, body: { subject: "Printer offline", description: "The office printer shows offline", ...fields } }), 201);
const deliveries = (ticketId, userId) => TicketDelivery.find({ ticketId, userId }).lean();
const name = (p) => `${p.firstName} ${p.lastName}`;

describe("raising a ticket", () => {
  test("the signed-in person is the requester, with their name and email; requester and cc in the body are ignored", async () => {
    const ticket = await raise(w.e1.token, { requesterId: w.e2.user._id, cc: [w.e2.user._id] });
    assert.equal(ticket.requesterId, w.e1.user._id);
    assert.equal(ticket.requesterName, "Emp One");
    assert.equal(ticket.requesterEmail, `e1${w.tag}@example.test`);
    assert.deepEqual(ticket.cc, []);
    const mine = await ok(api.get("/api/tickets", { token: w.e1.token }));
    assert.ok(mine.tickets.some((t) => t._id === ticket._id));
    assert.equal((await api.get(`/api/tickets/${ticket._id}`, { token: w.e2.token })).status, 404, "another member can't open it");
  });

  test("every member has Tickets, including one created with no switches at all", async () => {
    const created = await api.post("/api/users", { token: w.adminC, body: { username: `nos${w.tag}`, firstName: "No", lastName: "Switches", email: `nos${w.tag}@example.test`, role: "employee", password: "Passw0rd#12", mustChangePassword: false, access: [] } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const token = (await login(api, `nos${w.tag}`, "Passw0rd#12")).token;
    assert.equal((await api.get("/api/tickets", { token })).status, 200);
    await raise(token);
    for (const person of [w.r1, w.teacher1, w.manager, w.rB]) assert.equal((await api.get("/api/tickets", { token: person.token })).status, 200);
    // Saving someone's switches can't take Tickets away.
    const saved = await api.put(`/api/tool-access/permissions/${w.e2.user._id}`, { token: w.adminC, body: { access: ["communication", "tickets"] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await api.get("/api/tickets", { token: w.e2.token })).status, 200);
  });
});

describe("assigned to", () => {
  test("the list is every active staff member, from the database, and never students or inactive people", async () => {
    const leaver = await createUser(api, w.adminC, { username: `lv${w.tag}`, firstName: "Lea", lastName: "Ver", role: "employee" });
    await User.updateOne({ _id: leaver.user._id }, { $set: { isActive: false } });
    const meta = await ok(api.get("/api/tickets/meta", { token: w.e1.token }));
    const ids = meta.assignees.map((p) => p._id);
    for (const person of [w.manager, w.e1, w.e2]) assert.ok(ids.includes(person.user._id), name(person.user));
    assert.ok(!ids.includes(leaver.user._id), "inactive people are not listed");
    assert.equal((await api.post("/api/tickets", { token: w.e1.token, body: { subject: "x", description: "y", agentId: leaver.user._id } })).status, 400);

    const academy = await ok(api.get("/api/tickets/meta", { token: w.r1.token }));
    assert.ok(academy.assignees.some((p) => p._id === w.teacher2.user._id));
    assert.ok(!academy.assignees.some((p) => p._id === w.s2.user._id || p._id === w.s1.user._id), "students are never assignees");
    assert.equal((await api.post("/api/tickets", { token: w.r1.token, body: { subject: "x", description: "y", agentId: w.s2.user._id } })).status, 400, "students can't be assigned");
    assert.equal((await api.post("/api/tickets", { token: w.r1.token, body: { subject: "x", description: "y", agentId: w.e1.user._id } })).status, 400, "nobody from another organization");
  });

  test("a chosen assignee gets the ticket in their own list, and the change is in the history", async () => {
    const ticket = await raise(w.r1.token, { agentId: w.teacher2.user._id });
    assert.equal(ticket.agentId, w.teacher2.user._id);
    const bucket = await ok(api.get("/api/tickets?agentId=me", { token: w.teacher2.token }));
    assert.ok(bucket.tickets.some((t) => t._id === ticket._id));
    const filtered = await ok(api.get(`/api/tickets?agentId=${w.teacher2.user._id}`, { token: w.adminA }));
    assert.ok(filtered.tickets.some((t) => t._id === ticket._id));
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminA, body: { agentId: w.teacher1.user._id, reason: "Shift change" } }));
    const detail = await ok(api.get(`/api/tickets/${ticket._id}`, { token: w.adminA }));
    const moved = detail.events.find((e) => e.kind === "assignment");
    assert.equal(moved.meta.toName, "Tea One");
    assert.equal(moved.meta.transferReason, "Shift change");
  });
});

describe("email notifications", () => {
  test("the requester is emailed on creation, replies, status and priority; internal notes never reach them", async () => {
    const ticket = await raise(w.e1.token);
    let rows = await deliveries(ticket._id, w.e1.user._id);
    assert.deepEqual(rows.map((r) => [r.channel, r.status]), [["email", "sent"]], "creation confirmation by email");

    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminC, body: { body: "Secret workaround", isNote: true } }), 201);
    rows = await deliveries(ticket._id, w.e1.user._id);
    assert.equal(rows.length, 1, "an internal note sends the requester nothing");

    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminC, body: { body: "Please restart it" } }), 201);
    await ok(api.post(`/api/tickets/${ticket._id}/status`, { token: w.adminC, body: { status: "in_progress" } }));
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminC, body: { priority: "urgent" } }));
    rows = await deliveries(ticket._id, w.e1.user._id);
    const emailed = (prefix) => rows.some((r) => r.channel === "email" && r.deliveryKey.includes(`:${prefix}:`));
    for (const prefix of ["received", "reply", "status", "priority"]) assert.ok(emailed(prefix), prefix);
    assert.ok(rows.every((r) => r.status === "sent"), JSON.stringify(rows));
  });

  test("an event switched off in Ticket Settings sends no email, but the in-app notice still goes", async () => {
    const off = await ok(api.put("/api/tickets/settings/config", { token: w.adminC, body: { emailNotifications: { reply: false } } }));
    assert.equal(off.emailNotifications.reply, false);
    assert.equal(off.emailNotifications.status, true);
    try {
      const ticket = await raise(w.e1.token);
      await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminC, body: { body: "Quiet reply" } }), 201);
      const rows = (await deliveries(ticket._id, w.e1.user._id)).filter((r) => r.deliveryKey.includes(":reply:"));
      assert.deepEqual(rows.map((r) => r.channel), ["in_app"]);
      assert.equal((await api.put("/api/tickets/settings/config", { token: w.e1.token, body: { emailNotifications: { reply: true } } })).status, 403);
    } finally {
      await ok(api.put("/api/tickets/settings/config", { token: w.adminC, body: { emailNotifications: { reply: true } } }));
    }
  });

  test("the emails say what happened, link to the ticket and share one thread", () => {
    const { createdEmail, statusEmail, replyEmail, threadHeaders } = require("../utils/tickets/emails");
    const previous = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = "https://portal.example.test/";
    try {
      const ticket = { _id: "64b000000000000000000001", ticketKey: "TKT-001001", subject: "VPN down", description: "Cannot connect", createdAt: new Date("2026-01-02T03:04:05Z") };
      const created = createdEmail(ticket, "Open");
      assert.equal(created.subject, "Your support ticket has been created — #TKT-001001");
      for (const part of ["TKT-001001", "VPN down", "Cannot connect", "Status: Open", "2026", "https://portal.example.test/tickets/64b000000000000000000001"]) assert.ok(created.text.includes(part), part);
      const status = statusEmail(ticket, "Resolved", "Status changed from Open to Resolved", "Helpdesk");
      assert.equal(status.subject, "Update on your support ticket — #TKT-001001");
      for (const part of ["Status: Resolved", "Latest update: Status changed from Open to Resolved", "Handled by: Helpdesk", "Updated:"]) assert.ok(status.text.includes(part), part);
      const reply = replyEmail(ticket, "Open", "Try again now", "Tea One");
      assert.equal(reply.subject, "New reply on your support ticket — #TKT-001001");
      assert.ok(reply.text.includes("Try again now") && reply.text.includes("Tea One") && reply.text.includes("/tickets/"));
      assert.deepEqual(threadHeaders(ticket), { References: "<ticket-64b000000000000000000001@portal.local>", "In-Reply-To": "<ticket-64b000000000000000000001@portal.local>" });
    } finally {
      if (previous === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = previous;
    }
  });
});

describe("an organization with its own database", () => {
  async function withDb(uri, fn) {
    const conn = await mongoose.createConnection(uri).asPromise();
    try {
      return await fn(conn.db);
    } finally {
      await conn.close();
    }
  }

  test("a new, empty database is set up for Tickets on first use, and tickets are saved only there", async () => {
    const own = server.extraDatabaseUri();
    await ok(api.put("/api/tenant-database", { token: w.adminB, body: { uri: own.uri } }));
    const orgId = new mongoose.Types.ObjectId(w.B.organization._id);
    assert.equal(await Ticket.countDocuments({ organizationId: orgId }), 0, "organization B has no tickets yet");

    // What an approved migration leaves behind: the organization's records in its own database, then switched over.
    await withDb(server.uri, async (shared) => withDb(own.uri, async (target) => {
      for (const { name: coll } of await shared.listCollections().toArray()) {
        if (coll === "organizations" || coll.startsWith("system.")) continue;
        const docs = await shared.collection(coll).find({ organizationId: orgId }).toArray();
        if (docs.length) await target.collection(coll).insertMany(docs);
      }
      assert.equal(await target.collection("tickets").countDocuments(), 0);
      await shared.collection("organizations").updateOne({ _id: orgId }, { $set: { "database.mode": "dedicated", "database.activatedAt": new Date() } });
    }));
    await new Promise((r) => setTimeout(r, 700));

    const first = await raise(w.rB.token, { subject: "Own DB one" });
    const second = await raise(w.rB.token, { subject: "Own DB two" });
    assert.deepEqual([first.ticketKey, second.ticketKey], ["TKT-000001", "TKT-000002"]);
    await ok(api.post(`/api/tickets/${first._id}/replies`, { token: w.adminB, body: { body: "Seen" } }), 201);
    const listed = await ok(api.get("/api/tickets", { token: w.adminB }));
    assert.equal(listed.total, 2);
    assert.equal((await api.get(`/api/tickets/${first._id}`, { token: w.adminA })).status, 404, "another organization can't open it");

    await withDb(own.uri, async (target) => {
      assert.equal(await target.collection("tickets").countDocuments({ organizationId: orgId }), 2);
      assert.ok(await target.collection("ticketevents").countDocuments({ ticketId: new mongoose.Types.ObjectId(first._id) }) >= 2);
      assert.equal((await target.collection("ticketcounters").findOne({ organizationId: orgId })).seq, 2);
      assert.equal(await target.collection("ticketconfigs").countDocuments({ organizationId: orgId }), 1);
      assert.ok(await target.collection("ticketcategories").countDocuments({ organizationId: orgId }) > 0);
      const indexes = (await target.collection("tickets").indexes()).map((i) => i.name);
      assert.ok(indexes.includes("organizationId_1_number_1"), indexes.join(", "));
    });
    assert.equal(await Ticket.countDocuments({ organizationId: orgId }), 0, "nothing was written to the shared database");
  });
});
