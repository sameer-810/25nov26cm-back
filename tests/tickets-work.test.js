// Agent work on a ticket: tasks, time, resolution, closure rules, watchers and agent-only fields.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, addRequesters } = require("./helpers");

let server;
let api;
let w;
let Ticket;
let Notification;
let runScheduledRules;

before(async () => {
  server = await startServer({ SMTP_HOST: "json", MAIL_FROM: "support@example.test" });
  api = makeClient(server.baseUrl);
  w = await addRequesters(api, await buildWorld(api));
  await mongoose.connect(server.uri);
  Ticket = require("../models/Ticket");
  Notification = require("../models/Notification");
  ({ runScheduledRules } = require("../jobs/ticketSchedule"));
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

const raise = (token, fields = {}) => ok(api.post("/api/tickets", { token, body: { subject: "Printer jam", description: "Paper stuck", ...fields } }), 201);
const detail = (token, id) => ok(api.get(`/api/tickets/${id}`, { token }));
const setStatus = (token, id, status) => api.post(`/api/tickets/${id}/status`, { token, body: { status } });
const rules = (type, stage, rule) => ({ closureRules: { [type]: { [stage]: rule } } });

describe("tasks", () => {
  let ticket;
  let group;
  before(async () => {
    group = await ok(api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: "Work desk", memberIds: [w.teacher1.user._id] } }), 201);
    ticket = await raise(w.r1.token, { subject: "Tasks ticket" });
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminA, body: { groupId: group._id } }));
  });

  test("an agent adds and completes a task, and a repeat records nothing more", async () => {
    const task = await ok(api.post(`/api/tickets/${ticket._id}/tasks`, { token: w.teacher1.token, body: { title: "Check tray", assigneeId: w.teacher1.user._id } }), 201);
    await ok(api.put(`/api/tickets/${ticket._id}/tasks/${task._id}`, { token: w.teacher1.token, body: { status: "done" } }));
    await ok(api.put(`/api/tickets/${ticket._id}/tasks/${task._id}`, { token: w.teacher1.token, body: { status: "done" } }));
    const seen = await detail(w.teacher1.token, ticket._id);
    assert.equal(seen.tasks[0].status, "done");
    assert.equal(seen.events.filter((e) => e.kind === "task" && e.meta.action === "completed").length, 1);
  });

  test("a task can only be held by an agent of the ticket", async () => {
    for (const person of [w.r2, w.s2]) {
      const res = await api.post(`/api/tickets/${ticket._id}/tasks`, { token: w.teacher1.token, body: { title: "x", assigneeId: person.user._id } });
      assert.equal(res.status, 400);
    }
  });

  test("tasks never reach the requester, in the response or the timeline", async () => {
    const seen = await detail(w.r1.token, ticket._id);
    assert.equal(seen.tasks, undefined);
    assert.ok(!JSON.stringify(seen).includes("Check tray"));
  });

  test("requesters and other organizations can't touch tasks", async () => {
    const [task] = (await detail(w.adminA, ticket._id)).tasks;
    assert.equal((await api.post(`/api/tickets/${ticket._id}/tasks`, { token: w.r1.token, body: { title: "Mine" } })).status, 403);
    assert.equal((await api.put(`/api/tickets/${ticket._id}/tasks/${task._id}`, { token: w.r1.token, body: { status: "open" } })).status, 403);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/tasks`, { token: w.adminB, body: { title: "Foreign" } })).status, 404);
  });

  test("a task id from another ticket is refused", async () => {
    const [task] = (await detail(w.adminA, ticket._id)).tasks;
    const other = await raise(w.r1.token);
    assert.equal((await api.put(`/api/tickets/${other._id}/tasks/${task._id}`, { token: w.adminA, body: { status: "open" } })).status, 404);
    assert.equal((await api.del(`/api/tickets/${other._id}/tasks/${task._id}`, { token: w.adminA })).status, 404);
  });
});

describe("time entries", () => {
  test("agents log time, requesters never see it, and only the author or an admin removes it", async () => {
    const group = await ok(api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: "Time desk", memberIds: [w.teacher1.user._id, w.teacher2.user._id] } }), 201);
    const ticket = await raise(w.r1.token);
    await ok(api.post(`/api/tickets/${ticket._id}/assign`, { token: w.adminA, body: { groupId: group._id } }));
    const entry = await ok(api.post(`/api/tickets/${ticket._id}/time`, { token: w.teacher1.token, body: { minutes: 30, note: "Secret effort" } }), 201);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/time`, { token: w.teacher1.token, body: { minutes: 0 } })).status, 400);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/time`, { token: w.r1.token, body: { minutes: 5 } })).status, 403);

    const asRequester = await detail(w.r1.token, ticket._id);
    assert.equal(asRequester.timeEntries, undefined);
    assert.ok(!JSON.stringify(asRequester).includes("Secret effort"));

    assert.equal((await api.del(`/api/tickets/${ticket._id}/time/${entry._id}`, { token: w.teacher2.token })).status, 404);
    await ok(api.del(`/api/tickets/${ticket._id}/time/${entry._id}`, { token: w.teacher1.token }));
    assert.equal((await detail(w.adminA, ticket._id)).timeEntries.length, 0);
  });
});

describe("resolution notes", () => {
  test("public notes reach the requester, private ones don't", async () => {
    const ticket = await raise(w.e1.token, { subject: "Resolution" });
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminC, body: { resolutionNotes: "Replaced the cable", resolutionPrivateNotes: "Vendor error" } }));
    const asRequester = await detail(w.e1.token, ticket._id);
    assert.equal(asRequester.ticket.resolutionNotes, "Replaced the cable");
    assert.ok(!JSON.stringify(asRequester).includes("Vendor error"));
    // The requester's manager supervises the ticket as an agent, so they read the private note too.
    assert.equal((await detail(w.manager.token, ticket._id)).ticket.resolutionPrivateNotes, "Vendor error");
    const list = await ok(api.get("/api/tickets?q=Resolution", { token: w.e1.token }));
    assert.ok(!JSON.stringify(list).includes("Vendor error"));
    assert.equal((await detail(w.adminC, ticket._id)).ticket.resolutionPrivateNotes, "Vendor error");
  });

  test("a requester can't write them", async () => {
    const ticket = await raise(w.e1.token);
    assert.equal((await api.put(`/api/tickets/${ticket._id}`, { token: w.e1.token, body: { resolutionNotes: "Done" } })).status, 403);
  });
});

describe("closure rules", () => {
  before(async () => {
    await ok(api.put("/api/tickets/settings/config", { token: w.adminB, body: {
      closureRules: {
        incident: { resolve: { timeEntry: true, tasksDone: true }, close: { childrenClosed: true } },
        service_request: { close: { timeEntry: true } },
      },
    } }));
  });
  const make = (fields) => raise(w.rB.token, fields);

  test("rules are saved per type and stage and start off", async () => {
    const config = await ok(api.get("/api/tickets/settings/config", { token: w.adminB }));
    assert.equal(config.closureRules.incident.resolve.timeEntry, true);
    assert.equal(config.closureRules.incident.close.timeEntry, false);
    assert.equal(config.closureRules.major_incident.resolve.timeEntry, false);
    const fresh = await ok(api.get("/api/tickets/settings/config", { token: w.adminC }));
    assert.equal(fresh.closureRules.incident.resolve.timeEntry, false);
  });

  test("a single change is blocked until the time entry and tasks are done", async () => {
    const ticket = await make();
    const blocked = await setStatus(w.adminB, ticket._id, "resolved");
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.message, /time entry/);
    await ok(api.post(`/api/tickets/${ticket._id}/time`, { token: w.adminB, body: { minutes: 10 } }), 201);
    const task = await ok(api.post(`/api/tickets/${ticket._id}/tasks`, { token: w.adminB, body: { title: "Finish" } }), 201);
    const stillBlocked = await setStatus(w.adminB, ticket._id, "resolved");
    assert.equal(stillBlocked.status, 400);
    assert.match(stillBlocked.body.message, /tasks/);
    await ok(api.put(`/api/tickets/${ticket._id}/tasks/${task._id}`, { token: w.adminB, body: { status: "done" } }));
    await ok(setStatus(w.adminB, ticket._id, "resolved"));
  });

  test("a removed time entry stops counting", async () => {
    const ticket = await make();
    const entry = await ok(api.post(`/api/tickets/${ticket._id}/time`, { token: w.adminB, body: { minutes: 10 } }), 201);
    await ok(api.del(`/api/tickets/${ticket._id}/time/${entry._id}`, { token: w.adminB }));
    assert.equal((await setStatus(w.adminB, ticket._id, "resolved")).status, 400);
  });

  test("rules follow the ticket's type and the stage", async () => {
    const request = await make({ type: "service_request" });
    await ok(setStatus(w.adminB, request._id, "resolved"));
    assert.equal((await setStatus(w.adminB, request._id, "closed")).status, 400);
    const major = await make({ type: "major_incident" });
    await ok(setStatus(w.adminB, major._id, "closed"));
  });

  test("close can require child tickets to be closed, not just resolved", async () => {
    const parent = await make();
    await ok(api.post(`/api/tickets/${parent._id}/time`, { token: w.adminB, body: { minutes: 5 } }), 201);
    const child = await make({ type: "major_incident" });
    await ok(api.put(`/api/tickets/${child._id}`, { token: w.adminB, body: { parentId: parent._id } }));
    await ok(setStatus(w.adminB, child._id, "resolved"));
    await ok(setStatus(w.adminB, parent._id, "resolved"));
    const blocked = await setStatus(w.adminB, parent._id, "closed");
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.message, /child/);
    await ok(setStatus(w.adminB, child._id, "closed"));
    await ok(setStatus(w.adminB, parent._id, "closed"));
  });

  test("bulk changes report the block for each ticket and change nothing", async () => {
    const blocked = await make();
    const allowed = await make({ type: "major_incident" });
    const { results } = await ok(api.post("/api/tickets/bulk", { token: w.adminB, body: { ids: [blocked._id, allowed._id], action: "status", value: "resolved" } }));
    assert.deepEqual(results.map((r) => r.ok), [false, true]);
    assert.match(results[0].message, /time entry/);
    assert.equal((await Ticket.findById(blocked._id)).statusType, "open");
  });

  test("an event automation can't get round the rule, and the failure is logged", async () => {
    await ok(api.post("/api/tickets/settings/automations", { token: w.adminB, body: {
      name: "Auto resolve urgent", event: "priority_changed", conditions: [{ field: "priority", value: "urgent" }], actions: [{ type: "set_status", value: "resolved" }],
    } }), 201);
    const ticket = await make();
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminB, body: { priority: "urgent" } }));
    assert.equal((await Ticket.findById(ticket._id)).statusType, "open");
    const runs = await ok(api.get("/api/tickets/settings/automation-runs", { token: w.adminB }));
    const run = runs.find((r) => String(r.ticketId?._id) === ticket._id);
    assert.equal(run.status, "failed");
    assert.match(run.error, /time entry/);
  });

  test("a scheduled rule can't get round the rule either", async () => {
    await ok(api.post("/api/tickets/settings/automations", { token: w.adminB, body: {
      name: "Auto resolve old", event: "scheduled", schedule: { anchor: "createdAt", afterHours: 1 },
      actions: [{ type: "set_status", value: "resolved" }],
    } }), 201);
    const ticket = await make({ subject: "Old incident" });
    // Mongoose won't change createdAt, so this goes straight to the collection.
    await Ticket.collection.updateOne({ _id: new mongoose.Types.ObjectId(ticket._id) }, { $set: { createdAt: new Date(Date.now() - 2 * 3600000) } });
    await runScheduledRules();
    assert.equal((await Ticket.findById(ticket._id)).statusType, "open");
    const run = await require("../models/TicketAutomationRun").findOne({ ticketId: ticket._id }).lean();
    assert.equal(run.status, "failed");
  });

  test("a scenario can't get round the rule, and agents get the reason", async () => {
    const scenario = await ok(api.post("/api/tickets/settings/scenarios", { token: w.adminB, body: { name: "Quick resolve", actions: [{ type: "add_tag", value: "quick" }, { type: "set_status", value: "resolved" }] } }), 201);
    const ticket = await make();
    const res = await api.post(`/api/tickets/${ticket._id}/scenarios/${scenario._id}`, { token: w.adminB });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /time entry/);
    const stored = await Ticket.findById(ticket._id);
    assert.equal(stored.statusType, "open");
    assert.deepEqual([...stored.tags], []);
  });

  test("reopening is never blocked", async () => {
    const ticket = await make({ type: "major_incident" });
    await ok(setStatus(w.adminB, ticket._id, "resolved"));
    await ok(api.post(`/api/tickets/${ticket._id}/reopen`, { token: w.rB.token }));
  });

  test("a requester can't change the rules", async () => {
    assert.equal((await api.put("/api/tickets/settings/config", { token: w.rB.token, body: { closureRules: {} } })).status, 403);
  });
});

describe("watchers", () => {
  test("anyone who can see a ticket can watch it, and repeats and races add one entry", async () => {
    const ticket = await raise(w.r1.token);
    await Promise.all(Array.from({ length: 5 }, () => api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.r1.token })));
    assert.equal((await Ticket.findById(ticket._id)).watchers.length, 1);
    assert.equal((await detail(w.r1.token, ticket._id)).permissions.watching, true);
    await ok(api.del(`/api/tickets/${ticket._id}/watchers/${w.r1.user._id}`, { token: w.r1.token }));
    assert.equal((await detail(w.r1.token, ticket._id)).permissions.watching, false);
  });

  test("someone who can't see the ticket can't be added or add themselves", async () => {
    const ticket = await raise(w.r1.token);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.adminA, body: { userId: w.r2.user._id } })).status, 400);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.r2.token })).status, 404);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.adminA, body: { userId: w.e1.user._id } })).status, 400);
    assert.equal((await api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.adminB })).status, 404);
  });

  test("a requester can't add or remove someone else", async () => {
    const ticket = await raise(w.r1.token);
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminA, body: { cc: [w.teacher2.user._id] } }));
    assert.equal((await api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.r1.token, body: { userId: w.teacher2.user._id } })).status, 403);
    await ok(api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.adminA, body: { userId: w.teacher2.user._id } }), 201);
    assert.equal((await api.del(`/api/tickets/${ticket._id}/watchers/${w.teacher2.user._id}`, { token: w.r1.token })).status, 403);
  });

  test("the list of watchers stays with agents", async () => {
    const ticket = await raise(w.r1.token);
    await ok(api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.adminA, body: {} }), 201);
    const seen = await detail(w.r1.token, ticket._id);
    assert.equal(seen.ticket.watchers, undefined);
    const list = await ok(api.get("/api/tickets", { token: w.r1.token }));
    assert.ok(list.tickets.every((t) => t.watchers === undefined));
    assert.equal((await detail(w.adminA, ticket._id)).ticket.watchers.length, 1);
  });

  test("watchers hear about public replies, and lose that with their access", async () => {
    const ticket = await raise(w.r1.token);
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminA, body: { cc: [w.teacher2.user._id] } }));
    await ok(api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.teacher2.token }), 201);
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminA, body: { cc: [] } }));
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, body: { body: "Update" } }), 201);
    assert.equal(await Notification.countDocuments({ relatedId: ticket._id, userId: w.teacher2.user._id }), 0);
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminA, body: { cc: [w.teacher2.user._id] } }));
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, body: { body: "Second" } }), 201);
    assert.equal(await Notification.countDocuments({ relatedId: ticket._id, userId: w.teacher2.user._id }), 1);
  });

  test("being a watcher never opens a ticket", async () => {
    const ticket = await raise(w.r1.token);
    await Ticket.updateOne({ _id: ticket._id }, { $set: { watchers: [w.r2.user._id] } });
    assert.equal((await api.get(`/api/tickets/${ticket._id}`, { token: w.r2.token })).status, 404);
  });

  test("internal notes don't notify a requester who is watching", async () => {
    const ticket = await raise(w.r1.token);
    await ok(api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.r1.token }), 201);
    const before_ = await Notification.countDocuments({ relatedId: ticket._id, userId: w.r1.user._id });
    await ok(api.post(`/api/tickets/${ticket._id}/replies`, { token: w.adminA, body: { body: "Hidden", isNote: true } }), 201);
    assert.equal(await Notification.countDocuments({ relatedId: ticket._id, userId: w.r1.user._id }), before_);
  });

  test("the watching filter lists only the caller's own", async () => {
    const ticket = await raise(w.r1.token, { subject: "Watched by admin zz" });
    await ok(api.post(`/api/tickets/${ticket._id}/watchers`, { token: w.adminA }), 201);
    const mine = await ok(api.get("/api/tickets?watching=true&q=Watched by admin zz", { token: w.adminA }));
    assert.equal(mine.total, 1);
    const theirs = await ok(api.get("/api/tickets?watching=true&q=Watched by admin zz", { token: w.r1.token }));
    assert.equal(theirs.total, 0);
  });
});

describe("agent-only fields", () => {
  test("a requester's planned dates, source and major incident details are ignored", async () => {
    const ticket = await raise(w.e1.token, {
      type: "major_incident", source: "phone", plannedStartAt: "2030-01-01", plannedEffort: "2h",
      majorIncident: { incidentType: "full_outage", businessImpact: "Everything" },
    });
    const stored = await Ticket.findById(ticket._id).lean();
    assert.equal(stored.source, "portal");
    assert.equal(stored.plannedStartAt, undefined);
    assert.equal(stored.plannedEffort, undefined);
    assert.equal(stored.majorIncident?.incidentType, undefined);
  });

  test("an agent sets them, and someone who only follows the ticket doesn't receive them", async () => {
    const ticket = await ok(api.post("/api/tickets", { token: w.adminC, body: {
      subject: "Outage", description: "Down", source: "phone", type: "major_incident",
      plannedStartAt: "2030-01-01T09:00:00Z", plannedEndAt: "2030-01-02T09:00:00Z", plannedEffort: "2h",
      majorIncident: { incidentType: "full_outage", businessImpact: "All sites", impactedLocations: "Lahore", customersImpacted: 40 },
    } }), 201);
    assert.equal(ticket.source, "phone");
    assert.equal(ticket.majorIncident.customersImpacted, 40);
    await ok(api.put(`/api/tickets/${ticket._id}`, { token: w.adminC, body: { cc: [w.e1.user._id] } }));
    const seen = await detail(w.e1.token, ticket._id);
    assert.equal(seen.ticket.majorIncident, undefined);
    assert.equal(seen.ticket.plannedEffort, undefined);
    assert.equal(seen.ticket.plannedStartAt, undefined);
  });

  test("nobody, an agent included, raises a ticket for someone else, and bad values are refused", async () => {
    const base = { subject: "x", description: "y" };
    const forOther = await api.post("/api/tickets", { token: w.adminC, body: { ...base, requesterId: w.r1.user._id } });
    assert.equal(forOther.status, 201);
    assert.notEqual(forOther.body.requesterId, w.r1.user._id, "the requester is always the signed-in person");
    assert.equal((await api.post("/api/tickets", { token: w.adminC, body: { ...base, plannedStartAt: "2030-01-02", plannedEndAt: "2030-01-01" } })).status, 400);
    assert.equal((await api.post("/api/tickets", { token: w.adminC, body: { ...base, type: "major_incident", majorIncident: { incidentType: "bad" } } })).status, 400);
    assert.equal((await api.post("/api/tickets", { token: w.e1.token, body: { ...base, requesterId: w.e2.user._id } })).body.requesterId, w.e1.user._id);
  });

  test("a ticket linked to something the requester can't see doesn't show it", async () => {
    const mine = await raise(w.r1.token);
    const other = await raise(w.r2.token, { subject: "Someone else's trouble" });
    await ok(api.post(`/api/tickets/${mine._id}/related`, { token: w.adminA, body: { ticketId: other._id } }), 201);
    await ok(api.put(`/api/tickets/${other._id}`, { token: w.adminA, body: { parentId: mine._id } }));
    const seen = await detail(w.r1.token, mine._id);
    assert.ok(!JSON.stringify(seen).includes("Someone else's trouble"));
  });
});
