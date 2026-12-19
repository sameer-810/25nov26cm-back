// Notification sound categories, the ticket-assignment alert and its acknowledgement, timed lead and
// fee reminders, and push-token registration.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");
const mongoose = require("mongoose");
const { messagesFor } = require("../utils/push");
const { sendDueReminders } = require("../utils/reminders");

let server;
let api;
let w;
let agent1;
let agent2;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const status = async (promise) => (await promise).status;
const inbox = async (token) => (await ok(api.get("/api/notifications?limit=100", { token }))).notifications;
const alertsFor = async (token, ticketId) => (await inbox(token)).filter((n) => n.category === "ticket_assigned" && String(n.relatedId) === String(ticketId));
const soon = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

before(async () => {
  server = await startServer({ PUSH_DISABLED: "true" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  agent1 = await createUser(api, w.adminA, { username: `ag1${w.tag}`, firstName: "Agent", lastName: "One", role: "manager" });
  agent2 = await createUser(api, w.adminA, { username: `ag2${w.tag}`, firstName: "Agent", lastName: "Two", role: "manager" });
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("ticket assignment alert", () => {
  let ticket;
  test("only the assigned person gets the alert, once, with the ticket's details", async () => {
    ticket = await ok(api.post("/api/tickets", { token: w.teacher1.token, body: { subject: "Projector broken", description: "Room 2" } }), 201);
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminA, body: { agentId: agent1.user._id } }));
    const alerts = await alertsFor(agent1.token, ticket._id);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].meta.ticketKey, ticket.ticketKey);
    assert.equal(alerts[0].meta.subject, "Projector broken");
    assert.ok(alerts[0].meta.priority);
    assert.equal(alerts[0].acknowledgedAt, undefined);
    assert.equal((await alertsFor(agent2.token, ticket._id)).length, 0, "not assigned: no alert");
    assert.equal((await alertsFor(w.teacher1.token, ticket._id)).length, 0, "the requester gets no alert");
  });

  test("acknowledging stops it; only the owner can acknowledge", async () => {
    const [alert] = await alertsFor(agent1.token, ticket._id);
    assert.equal(await status(api.put(`/api/notifications/${alert._id}/ack`, { token: agent2.token })), 404);
    const acked = await ok(api.put(`/api/notifications/${alert._id}/ack`, { token: agent1.token }));
    assert.ok(acked.acknowledgedAt);
  });

  test("reassignment alerts only the new assignee; opening the ticket acknowledges it", async () => {
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminA, body: { agentId: agent2.user._id } }));
    const [alert] = await alertsFor(agent2.token, ticket._id);
    assert.ok(alert && !alert.acknowledgedAt);
    assert.equal((await alertsFor(agent1.token, ticket._id)).length, 1, "no new alert for the previous assignee");
    await ok(api.get(`/api/tickets/${ticket._id}`, { token: agent2.token }));
    assert.ok((await alertsFor(agent2.token, ticket._id))[0].acknowledgedAt);
  });

  test("other notifications stay normal", async () => {
    const list = await inbox(w.teacher1.token);
    assert.ok(list.every((n) => n.category === "normal"));
  });
});

describe("reminders", () => {
  let lead;
  let invoice;
  test("a lead reminder is the person's own, and setting the same one twice makes one", async () => {
    lead = await ok(api.post("/api/enquiries", { token: w.adminA, body: { name: "Remind Lead", phone: `7${Date.now() % 1e9}` } }), 201);
    const dueAt = soon();
    const a = await ok(api.post(`/api/enquiries/${lead._id}/reminders`, { token: w.adminA, body: { dueAt, note: "Call back" } }), 201);
    const b = await ok(api.post(`/api/enquiries/${lead._id}/reminders`, { token: w.adminA, body: { dueAt } }), 201);
    assert.equal(a._id, b._id);
    assert.equal(a.state, "pending");
    assert.equal(a.subject, "Remind Lead");
    assert.equal((await ok(api.get("/api/reminders", { token: agent1.token }))).length, 0);
    assert.equal(await status(api.post(`/api/enquiries/${lead._id}/reminders`, { token: w.adminA, body: { dueAt: "2000-01-01T00:00:00Z" } })), 400);
  });

  test("a fee reminder needs fee access; students can't set one", async () => {
    invoice = await ok(api.post("/api/fees/invoices", { token: w.adminA, body: { studentId: w.s1.user._id, title: "Term fee", amountMinor: 100000, dueDate: "2099-06-01" } }), 201);
    const r = await ok(api.post(`/api/fees/invoices/${invoice._id}/reminders`, { token: w.adminA, body: { dueAt: soon() } }), 201);
    assert.equal(r.kind, "fee");
    assert.match(r.subject, /Term fee/);
    assert.equal(await status(api.post(`/api/fees/invoices/${invoice._id}/reminders`, { token: w.s1.token, body: { dueAt: soon() } })), 403);
  });

  test("a due reminder is sent once, as a reminder notification", async () => {
    const r = await ok(api.post(`/api/enquiries/${lead._id}/reminders`, { token: w.adminA, body: { dueAt: new Date(Date.now() + 500).toISOString() } }), 201);
    await new Promise((done) => setTimeout(done, 1000));
    assert.ok((await sendDueReminders()) >= 1);
    assert.equal(await sendDueReminders(), 0, "never twice");
    const sent = (await inbox(w.adminA)).filter((n) => n.category === "reminder" && n.meta?.reminderId === r._id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].meta.subject, "Remind Lead");
    const [now] = (await ok(api.get(`/api/reminders?refId=${lead._id}`, { token: w.adminA }))).filter((x) => x._id === r._id);
    assert.equal(now.state, "overdue", "sent but not yet done");
  });

  test("states: completed and dismissed are set by the owner only", async () => {
    const [r] = await ok(api.get(`/api/reminders?refId=${lead._id}`, { token: w.adminA }));
    assert.equal(await status(api.patch(`/api/reminders/${r._id}`, { token: agent1.token, body: { status: "completed" } })), 404);
    assert.equal((await ok(api.patch(`/api/reminders/${r._id}`, { token: w.adminA, body: { status: "dismissed" } }))).state, "dismissed");
    assert.equal(await status(api.patch(`/api/reminders/${r._id}`, { token: w.adminA, body: { status: "overdue" } })), 400);
  });
});

describe("push", () => {
  test("a phone registers its token for whoever signed in last", async () => {
    const token = "ExponentPushToken[abcdefghijklmnop]";
    assert.equal(await status(api.post("/api/notifications/push-token", { token: agent1.token, body: { token: "not-a-token" } })), 400);
    await ok(api.post("/api/notifications/push-token", { token: agent1.token, body: { token, platform: "android" } }));
    await ok(api.post("/api/notifications/push-token", { token: agent2.token, body: { token, platform: "android" } }));
    await ok(api.del("/api/notifications/push-token", { token: agent2.token, body: { token } }));
  });

  test("each category uses its own channel and sound; only ids go in the data", () => {
    const [ticket] = messagesFor(["t"], { _id: "n1", category: "ticket_assigned", relatedId: "abc", title: "T", message: "m" });
    assert.deepEqual([ticket.channelId, ticket.sound, ticket.data.url], ["ticket", "ticket.wav", "/tickets/abc"]);
    const [rem] = messagesFor(["t"], { _id: "n2", category: "reminder", title: "R", message: "m" });
    assert.deepEqual([rem.channelId, rem.sound], ["reminder", "reminder.wav"]);
    const [normal] = messagesFor(["t"], { _id: "n3", category: "normal", title: "N", message: "m" });
    assert.deepEqual([normal.channelId, normal.sound], ["normal", "notify.wav"]);
  });
});
