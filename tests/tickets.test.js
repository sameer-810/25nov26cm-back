const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, addRequesters, createUser, hasCloudinary } = require("./helpers");

let server;
let api;
let w;
let Ticket;
let Notification;
let TicketDelivery;
let runTicketSla;

const TARGETS = {
  low: { firstResponseMinutes: 600, resolutionMinutes: 6000 },
  medium: { firstResponseMinutes: 300, resolutionMinutes: 3000 },
  high: { firstResponseMinutes: 60, resolutionMinutes: 600 },
  urgent: { firstResponseMinutes: 15, resolutionMinutes: 120 },
};

before(async () => {
  server = await startServer({ SMTP_HOST: "json", MAIL_FROM: "support@example.test" });
  api = makeClient(server.baseUrl);
  w = await addRequesters(api, await buildWorld(api));
  await mongoose.connect(server.uri);
  Ticket = require("../models/Ticket");
  Notification = require("../models/Notification");
  TicketDelivery = require("../models/TicketDelivery");
  ({ runTicketSla } = require("../jobs/ticketSla"));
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

const raise = (token, fields = {}) => ok(api.post("/api/tickets", { token, body: { subject: "Cannot sign in", description: "It says wrong password", ...fields } }), 201);
const makeGroup = (token, fields) => ok(api.post("/api/tickets/settings/groups", { token, body: fields }), 201);

describe("ticket numbers", () => {
  test("numbers are readable, per organization and unique under load", async () => {
    const first = await raise(w.r1.token);
    assert.match(first.ticketKey, /^TKT-\d{6}$/);
    const created = await Promise.all(Array.from({ length: 100 }, (_, i) => raise(w.e1.token, { subject: `Load ${i}` })));
    const numbers = created.map((t) => t.number);
    assert.equal(new Set(numbers).size, 100);
    assert.equal(new Set(created.map((t) => t.ticketKey)).size, 100);
    assert.equal(await Ticket.countDocuments({ organizationId: created[0].organizationId }), 100);
  });

  test("missing subject and bad enums are refused", async () => {
    assert.equal((await api.post("/api/tickets", { token: w.r1.token, body: { description: "x" } })).status, 400);
    assert.equal((await api.post("/api/tickets", { token: w.r1.token, body: { subject: "x", description: "y", priority: "banana" } })).status, 400);
  });
});

describe("access", () => {
  let ticket;
  before(async () => { ticket = await raise(w.r1.token, { subject: "Private to r1" }); });

  test("another organization can neither read nor list a ticket", async () => {
    assert.equal((await api.get(`/api/tickets/${ticket._id}`, { token: w.adminB })).status, 404);
    assert.equal((await api.get(`/api/tickets/${ticket._id}`, { token: w.rB.token })).status, 404);
    const list = await ok(api.get("/api/tickets?q=Private", { token: w.adminB }));
    assert.equal(list.total, 0);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminB, body: { body: "hi" } })).status, 404);
  });

  test("a filter parameter can't widen what a user sees", async () => {
    const asOther = await ok(api.get(`/api/tickets?requesterId=${w.r1.user._id}&organizationId=${ticket.organizationId}`, { token: w.r2.token }));
    assert.equal(asOther.total, 0);
    assert.equal((await api.get(`/api/tickets/${ticket._id}`, { token: w.r2.token })).status, 404);
    assert.equal((await api.get(`/api/tickets/${ticket._id}`, { token: w.teacher1.token })).status, 404);
  });

  test("a requester can't manage, assign, archive or configure", async () => {
    const t = w.r1.token;
    assert.equal((await api.post(`/api/tickets/${ticket._id}/status`, { token: t, body: { status: "resolved" } })).status, 403);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/assign`, { token: t, body: { agentId: w.r1.user._id } })).status, 403);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/archive`, { token: t })).status, 403);
    assert.equal((await api.put(`/api/tickets/${ticket._id}`, { token: t, body: { priority: "urgent" } })).status, 403);
    assert.equal((await api.get("/api/tickets/settings/config", { token: t })).status, 403);
    assert.equal((await api.get("/api/tickets/reports/summary", { token: t })).status, 403);
  });

  test("students have no Tickets: listing and raising are refused", async () => {
    for (const student of [w.s1, w.studentB]) {
      const list = await api.get("/api/tickets", { token: student.token });
      assert.equal(list.status, 403);
      assert.equal(list.body.message, "Tickets are not available to students");
      const raised = await api.post("/api/tickets", { token: student.token, body: { subject: "x", description: "y" } });
      assert.equal(raised.status, 403);
      assert.equal(raised.body.message, "Tickets are not available to students");
    }
  });

  test("a superadmin has no tickets: each organization's are its own", async () => {
    assert.equal((await api.get(`/api/tickets/${ticket._id}`, { token: w.superToken })).status, 403);
    assert.equal((await api.get("/api/tickets?q=Private", { token: w.superToken })).status, 403);
    assert.equal((await api.get("/api/tickets/meta", { token: w.superToken })).status, 403);
  });

  test("a requester never sees internal notes", async () => {
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, body: { body: "secret note", isNote: true } }), 201);
    const asRequester = await ok(api.get(`/api/tickets/${ticket._id}`, { token: w.r1.token }));
    assert.ok(!JSON.stringify(asRequester.events).includes("secret note"));
    const asAdmin = await ok(api.get(`/api/tickets/${ticket._id}`, { token: w.adminA }));
    assert.ok(JSON.stringify(asAdmin.events).includes("secret note"));
    assert.equal((await api.post(`/api/tickets/${ticket._id}/replies`, { token: w.r1.token, body: { body: "x", isNote: true } })).status, 403);
  });

  test("a manager sees and works their team's tickets", async () => {
    const own = await raise(w.e1.token, { subject: "Team ticket" });
    const seen = await api.get(`/api/tickets/${own._id}`, { token: w.manager.token });
    assert.equal(seen.status, 200);
    assert.equal(seen.body.permissions.manage, true);
    assert.equal((await api.post(`/api/tickets/${own._id}/status`, { token: w.manager.token, body: { status: "resolved" } })).status, 200);
  });

  test("forced password change is blocked; an old Tickets feature switch no longer turns Tickets off", async () => {
    const pending = await createUser(api, w.adminA, { username: `fp${w.tag}`, firstName: "F", lastName: "P", role: "member", mustChangePassword: true });
    assert.equal((await api.get("/api/tickets", { token: pending.token })).status, 403);
    await ok(api.patch("/api/organizations/my/features", { token: w.adminB, body: { features: { tickets: false } } }));
    assert.equal((await api.get("/api/tickets", { token: w.adminB })).status, 200, "Tickets are compulsory");
    assert.equal((await api.get("/api/tickets", { token: w.rB.token })).status, 200);
    await ok(api.patch("/api/organizations/my/features", { token: w.adminB, body: { features: { tickets: true } } }));
  });
});

describe("assignment", () => {
  test("a category routes to its group, and reassignment leaves history", async () => {
    const group = await makeGroup(w.adminA, { name: "Helpdesk", memberIds: [w.teacher1.user._id], leadId: w.teacher2.user._id });
    const other = await makeGroup(w.adminA, { name: "Second line", memberIds: [w.teacher2.user._id] });
    const cats = (await ok(api.get("/api/tickets/meta", { token: w.adminA }))).categories;
    const login_ = cats.find((c) => c.name === "Login and Authentication");
    await ok(api.put(`/api/tickets/settings/categories/${login_._id}`, { token: w.adminA, body: { groupId: group._id } }));

    const ticket = await raise(w.r1.token, { categoryId: login_._id });
    assert.equal(ticket.groupId, group._id);

    const asAgent = await ok(api.get(`/api/tickets/${ticket._id}`, { token: w.teacher1.token }));
    assert.equal(asAgent.permissions.manage, true);

    assert.equal((await api.post(`/api/tickets/${ticket._id}/assign`, { token: w.teacher1.token, body: { agentId: w.s2.user._id } })).status, 400);
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.teacher1.token, body: { agentId: w.teacher1.user._id } }));
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminA, body: { groupId: other._id, agentId: w.teacher2.user._id } }));
    const { events } = await ok(api.get(`/api/tickets/${ticket._id}`, { token: w.adminA }));
    assert.equal(events.filter((e) => e.kind === "assignment").length, 2);
  });

  test("a member account can be picked when raising and works the ticket with no switch; students can't be picked", async () => {
    const member = await createUser(api, w.adminA, { username: `mem${w.tag}`, firstName: "Mem", lastName: "Ber", role: "member", memberAccess: { mcq: true } }, { tools: false });
    const ids = (await ok(api.get("/api/tickets/meta", { token: w.teacher1.token }))).assignees.map((p) => p._id);
    assert.ok(ids.includes(member.user._id), "a member is pickable without any permission switch");
    assert.ok(!ids.includes(w.s1.user._id) && !ids.includes(w.s2.user._id), "students never are");

    const ticket = await raise(w.teacher1.token, { subject: "Projector", agentId: member.user._id });
    assert.equal(ticket.agentId, member.user._id);
    const asMember = await ok(api.get(`/api/tickets/${ticket._id}`, { token: member.token }));
    assert.equal(asMember.permissions.manage, true);
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: member.token, body: { body: "Looking at it" } }), 201);

    assert.equal((await api.post("/api/tickets", { token: w.teacher1.token, body: { subject: "X", description: "Y", agentId: w.s1.user._id } })).status, 400);
  });

  test("an agent from another organization is refused", async () => {
    const ticket = await raise(w.r1.token);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminA, body: { agentId: w.e1.user._id } })).status, 400);
  });

  test("bulk actions report tickets the caller can't manage", async () => {
    const mine = await raise(w.e2.token, { subject: "Bulk" });
    const { results } = await ok(api.post("/api/tickets/bulk", { token: w.adminC, body: { ids: [mine._id, new mongoose.Types.ObjectId().toString()], action: "priority", value: "high" } }));
    assert.deepEqual(results.map((r) => r.ok), [true, false]);
    assert.equal((await Ticket.findById(mine._id)).priority, "high");
    const denied = await ok(api.post("/api/tickets/bulk", { token: w.e2.token, body: { ids: [mine._id], action: "archive" } }));
    assert.equal(denied.results[0].ok, false);
  });
});

describe("lifecycle", () => {
  test("invalid moves are refused and reopening works", async () => {
    const ticket = await raise(w.r2.token);
    const set = (status) => api.post(`/api/tickets/${ticket._id}/status`, { token: w.adminA, body: { status } });
    await ok(set("closed"));
    assert.equal((await set("resolved")).status, 400);
    assert.equal((await set("pending")).status, 400);
    assert.equal((await set("nonsense")).status, 400);
    const reopened = await ok(api.post(`/api/tickets/${ticket._id}/reopen`, { token: w.r2.token }));
    assert.equal(reopened.statusType, "open");
    assert.equal(reopened.reopenCount, 1);
    assert.equal(reopened.closedAt, undefined);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/reopen`, { token: w.r2.token })).status, 400);
  });

  test("a requester's reply moves a pending ticket back to open", async () => {
    const ticket = await raise(w.r2.token);
    await ok(api.post(`/api/tickets/${ticket._id}/status`, { token: w.adminA, body: { status: "awaiting_user" } }));
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.r2.token, body: { body: "Here it is" } }), 201);
    assert.equal((await Ticket.findById(ticket._id)).status, "open");
  });

  test("first response is recorded only for an agent's public reply", async () => {
    const ticket = await raise(w.r2.token);
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.r2.token, body: { body: "Any news?" } }), 201);
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, body: { body: "note", isNote: true } }), 201);
    assert.equal((await Ticket.findById(ticket._id)).firstResponseAt, undefined);
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, body: { body: "Looking" } }), 201);
    assert.ok((await Ticket.findById(ticket._id)).firstResponseAt);
  });

  test("a parent can't close before its children", async () => {
    const parent = await raise(w.r1.token, { subject: "Parent" });
    const child = await raise(w.r1.token, { subject: "Child" });
    await ok(api.put(`/api/tickets/${child._id}`, { token: w.adminA, body: { parentId: parent._id } }));
    assert.equal((await api.post(`/api/tickets/${parent._id}/status`, { token: w.adminA, body: { status: "closed" } })).status, 400);
    await ok(api.post(`/api/tickets/${child._id}/status`, { token: w.adminA, body: { status: "closed" } }));
    await ok(api.post(`/api/tickets/${parent._id}/status`, { token: w.adminA, body: { status: "closed" } }));
  });

  test("related tickets link both ways, but not across organizations", async () => {
    const a = await raise(w.r1.token);
    const b = await raise(w.r1.token);
    const foreign = await raise(w.e1.token);
    await ok(api.post(`/api/tickets/${a._id}/related`, { token: w.adminA, body: { ticketId: b._id } }), 201);
    assert.equal((await Ticket.findById(b._id)).relatedIds.length, 1);
    assert.equal((await api.post(`/api/tickets/${a._id}/related`, { token: w.adminA, body: { ticketId: foreign._id } })).status, 400);
  });

  test("archived tickets leave the default list", async () => {
    const ticket = await raise(w.r1.token, { subject: "Archive me zz" });
    await ok(api.post(`/api/tickets/${ticket._id}/archive`, { token: w.adminA }));
    assert.equal((await ok(api.get("/api/tickets?q=Archive me zz", { token: w.adminA }))).total, 0);
    assert.equal((await ok(api.get("/api/tickets?q=Archive me zz&archived=true", { token: w.adminA }))).total, 1);
  });

  test("the priority matrix sets priority when enabled", async () => {
    await ok(api.put("/api/tickets/settings/config", { token: w.adminB, body: { matrixEnabled: true, priorityMatrix: { high_high: "urgent" } } }));
    const ticket = await raise(w.rB.token, { urgency: "high", impact: "high", priority: "low" });
    assert.equal(ticket.priority, "urgent");
  });

  test("statuses can be renamed and added, not removed", async () => {
    const config = await ok(api.get("/api/tickets/settings/config", { token: w.adminB }));
    const statuses = config.statuses.map((s) => (s.key === "pending" ? { ...s, label: "On hold" } : s));
    const updated = await ok(api.put("/api/tickets/settings/config", { token: w.adminB, body: { statuses: [...statuses, { label: "Waiting on vendor", type: "open" }] } }));
    assert.equal(updated.statuses.length, 9);
    assert.equal((await api.put("/api/tickets/settings/config", { token: w.adminB, body: { statuses: statuses.slice(1) } })).status, 400);
  });
});

describe("SLA and automation", () => {
  test("deadlines come from the policy, and a pause pushes them out", async () => {
    await ok(api.post("/api/tickets/settings/sla-policies", { token: w.adminC, body: { name: "Standard", isDefault: true, targets: TARGETS, warnBeforeMinutes: 10 } }), 201);
    const ticket = await raise(w.e1.token, { priority: "urgent", subject: "Timed" });
    const due = new Date(ticket.sla.resolutionDueAt) - new Date(ticket.createdAt);
    assert.equal(due, 120 * 60000);

    await Ticket.updateOne({ _id: ticket._id }, { $set: { "sla.pausedAt": new Date(Date.now() - 30 * 60000), status: "pending", statusType: "pending" } });
    const resumed = await ok(api.post(`/api/tickets/${ticket._id}/status`, { token: w.adminC, body: { status: "open" } }));
    const moved = new Date(resumed.sla.resolutionDueAt) - new Date(ticket.sla.resolutionDueAt);
    assert.ok(Math.abs(moved - 30 * 60000) < 5000, String(moved));
    assert.equal(resumed.sla.pausedAt, undefined);
  });

  test("a bad policy is refused", async () => {
    const res = await api.post("/api/tickets/settings/sla-policies", { token: w.adminC, body: { name: "Bad", targets: { low: TARGETS.low } } });
    assert.equal(res.status, 400);
  });

  test("warnings and breaches fire once, even when the job runs twice at once", async () => {
    const group = await makeGroup(w.adminC, { name: "Support", memberIds: [w.e2.user._id], leadId: w.manager.user._id });
    const ticket = await raise(w.e1.token, { priority: "urgent", subject: "Breach me" });
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminC, body: { groupId: group._id, agentId: w.e2.user._id } }));

    const count = (title) => Notification.countDocuments({ relatedId: ticket._id, title });
    const key = ticket.ticketKey;
    await Ticket.updateOne({ _id: ticket._id }, { $set: { "sla.resolutionDueAt": new Date(Date.now() + 5 * 60000), "sla.firstResponseDueAt": new Date(Date.now() + 60 * 60000) } });
    await Promise.all([runTicketSla(), runTicketSla()]);
    await runTicketSla();
    assert.equal(await count(`SLA warning on ${key}`), 1);

    await Ticket.updateOne({ _id: ticket._id }, { $set: { "sla.resolutionDueAt": new Date(Date.now() - 60000) } });
    await Promise.all([runTicketSla(), runTicketSla()]);
    await runTicketSla();
    const breaches = await Notification.find({ relatedId: ticket._id, title: `SLA breached on ${key}` }).lean();
    assert.equal(new Set(breaches.map((n) => String(n.userId))).size, breaches.length);
    assert.ok(breaches.length >= 2);
    assert.ok((await Ticket.findById(ticket._id)).sla.resolutionBreachedAt);
  });

  test("paused tickets don't breach", async () => {
    const ticket = await raise(w.e1.token, { priority: "urgent" });
    await ok(api.post(`/api/tickets/${ticket._id}/status`, { token: w.adminC, body: { status: "pending" } }));
    await Ticket.updateOne({ _id: ticket._id }, { $set: { "sla.resolutionDueAt": new Date(Date.now() - 60000) } });
    await runTicketSla();
    assert.equal((await Ticket.findById(ticket._id)).sla.resolutionBreachedAt, undefined);
  });

  test("a breach escalates to the policy's group", async () => {
    const escalation = await makeGroup(w.adminA, { name: "Escalations", memberIds: [w.teacher2.user._id] });
    await ok(api.post("/api/tickets/settings/sla-policies", { token: w.adminA, body: { name: "Esc", isDefault: true, targets: TARGETS, escalateToGroupId: escalation._id } }), 201);
    const ticket = await raise(w.r1.token, { priority: "urgent" });
    await Ticket.updateOne({ _id: ticket._id }, { $set: { "sla.firstResponseDueAt": new Date(Date.now() - 60000) } });
    await runTicketSla();
    assert.equal(String((await Ticket.findById(ticket._id)).groupId), escalation._id);
  });

  test("an automation runs once per occurrence and is logged", async () => {
    await ok(api.post("/api/tickets/settings/automations", {
      token: w.adminC,
      body: {
        name: "Urgent alert",
        event: "priority_changed",
        conditions: [{ field: "priority", value: "urgent" }],
        actions: [{ type: "notify_admins" }, { type: "add_tag", value: "escalated" }],
      },
    }), 201);
    const ticket = await raise(w.e2.token, { priority: "low", subject: "Goes urgent" });
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminC, body: { priority: "urgent" } }));
    const after_ = await Ticket.findById(ticket._id);
    assert.ok(after_.tags.includes("escalated"));
    const runs = await ok(api.get("/api/tickets/settings/automation-runs", { token: w.adminC }));
    assert.equal(runs.filter((r) => String(r.ticketId?._id) === ticket._id && r.status === "success").length, 1);
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminC, body: { subject: "Same priority" } }));
    const again = await ok(api.get("/api/tickets/settings/automation-runs", { token: w.adminC }));
    assert.equal(again.filter((r) => String(r.ticketId?._id) === ticket._id).length, 1);
  });
});

describe("notifications and reports", () => {
  test("one in-app notification and one email per recipient, with delivery records", async () => {
    const ticket = await raise(w.r1.token, { subject: "Notify once" });
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, body: { body: "On it" } }), 201);
    const rows = await TicketDelivery.find({ ticketId: ticket._id, userId: w.r1.user._id }).lean();
    assert.deepEqual(rows.map((r) => r.status), rows.map(() => "sent"));
    // The requester's own new ticket is confirmed by email only; every later event goes both ways.
    const received = rows.filter((r) => r.deliveryKey.includes(":received:"));
    assert.deepEqual(received.map((r) => r.channel), ["email"]);
    const later = rows.filter((r) => !r.deliveryKey.includes(":received:"));
    assert.equal(later.filter((r) => r.channel === "email").length, later.filter((r) => r.channel === "in_app").length);
    const keys = rows.map((r) => r.deliveryKey);
    assert.equal(new Set(keys).size, keys.length);
  });

  test("reports reflect real tickets and stay inside the organization", async () => {
    const before_ = await ok(api.get("/api/tickets/reports/summary", { token: w.adminB }));
    await raise(w.rB.token, { priority: "high" });
    const after_ = await ok(api.get("/api/tickets/reports/summary", { token: w.adminB }));
    assert.equal(after_.total, before_.total + 1);
    assert.equal(after_.total, await Ticket.countDocuments({ organizationId: (await Ticket.findOne({ requesterId: w.rB.user._id })).organizationId, isArchived: false }));
    assert.ok(after_.byPriority.some((p) => p._id === "high"));
    assert.equal((await api.get("/api/tickets/reports/summary", { token: w.superToken })).status, 403);
  });

  test("the date filter limits reports", async () => {
    const summary = await ok(api.get("/api/tickets/reports/summary?from=2000-01-01&to=2000-01-02", { token: w.adminA }));
    assert.equal(summary.total, 0);
  });

  test("CSV export neutralises spreadsheet formulas", async () => {
    await raise(w.rB.token, { subject: "=HYPERLINK(1)" });
    const res = await api.get("/api/tickets/reports/export", { token: w.adminB });
    assert.equal(res.status, 200);
    const text = res.raw.toString("utf8");
    assert.ok(text.includes(`"'=HYPERLINK(1)"`));
    assert.ok(!text.includes(`,"=HYPERLINK`));
  });

  test("list filters work", async () => {
    const unassigned = await ok(api.get("/api/tickets?agentId=unassigned&priority=high&state=unresolved", { token: w.adminB }));
    assert.ok(unassigned.total >= 1);
    assert.ok(unassigned.tickets.every((t) => t.priority === "high" && !t.agentId));
    const overdue = await ok(api.get("/api/tickets?dueBy=overdue", { token: w.adminC }));
    assert.ok(overdue.tickets.every((t) => new Date(t.sla.resolutionDueAt) < new Date()));
  });
});

describe("attachments", { skip: !hasCloudinary() }, () => {
  test("attachments are stored privately and follow timeline visibility", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ticket = await raise(w.r1.token);
    const form = new FormData();
    form.append("body", "note with file");
    form.append("isNote", "true");
    form.append("files", new Blob([png], { type: "image/png" }), "shot.png");
    const event = await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, form }), 201);
    const id = event.attachments[0]._id;
    assert.equal((await api.get(`/api/tickets/${ticket._id}/attachments/${id}`, { token: w.adminA })).status, 200);
    assert.equal((await api.get(`/api/tickets/${ticket._id}/attachments/${id}`, { token: w.r1.token })).status, 404);
    const { events } = await ok(api.get(`/api/tickets/${ticket._id}`, { token: w.adminA }));
    assert.ok(!JSON.stringify(events).includes("publicId"));
  });

  test("a file whose content doesn't match its type is refused", async () => {
    const ticket = await raise(w.r1.token);
    const form = new FormData();
    form.append("body", "bad");
    form.append("files", new Blob(["not a png"], { type: "image/png" }), "shot.png");
    assert.equal((await api.post(`/api/tickets/${ticket._id}/replies`, { token: w.r1.token, form })).status, 400);
  });
});
