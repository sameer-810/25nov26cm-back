// Super Admin feature switches, and ownership transfer for tickets and leads:
// Mr A raises, Mr B works and hands on to Mr C, who hands on to Mr D, who resolves.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser, login, hasCloudinary } = require("./helpers");

let server;
let api;
let w;
let mrA, mrB, mrC, mrD, outsider, otherManager, noTickets;

const titles = async (token) => (await api.get("/api/notifications?limit=100", { token })).body.notifications.map((n) => n.title);
const setManager = (userId, managerId) => api.put("/api/tool-access", { token: w.adminC, body: { updates: [{ userId, managerId }] } });
const grant = (userId, flags) => api.put("/api/tool-access", { token: w.adminC, body: { updates: [{ userId, ...flags }] } });

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  mrA = w.e1;
  mrB = w.e2;
  mrC = await createUser(api, w.adminC, { username: `mrc${w.tag}`, firstName: "Mr", lastName: "C", role: "employee" });
  mrD = await createUser(api, w.adminC, { username: `mrd${w.tag}`, firstName: "Mr", lastName: "D", role: "employee" });
  otherManager = await createUser(api, w.adminC, { username: `mgo${w.tag}`, firstName: "Other", lastName: "Manager", role: "manager" });
  outsider = await createUser(api, w.adminC, { username: `out${w.tag}`, firstName: "Out", lastName: "Sider", role: "employee" });
  noTickets = await createUser(api, w.adminC, { username: `nt${w.tag}`, firstName: "No", lastName: "Tickets", role: "employee" }, { tools: false });
  // Mr A to D report to the manager; the outsider reports to another manager.
  for (const person of [mrA, mrB, mrC, mrD]) assert.equal((await setManager(person.user._id, w.manager.user._id)).status, 200);
  assert.equal((await setManager(outsider.user._id, otherManager.user._id)).status, 200);
});

after(async () => {
  if (server) await server.stop();
});

describe("Super Admin feature switches", () => {
  const orgUrl = () => `/api/organizations/${w.A.organization._id}`;
  let keptLead;

  test("switching CRM and Fees off blocks everyone in that organization, and only there", async () => {
    keptLead = (await api.post("/api/enquiries", { token: w.adminA, body: { name: "Kept Lead", phone: "9100000001" } })).body;
    assert.ok(keptLead._id);
    assert.equal((await api.put(orgUrl(), { token: w.superToken, body: { features: { crm: false, fees: false } } })).status, 200);

    assert.equal((await api.get("/api/enquiries", { token: w.adminA })).status, 403);
    assert.equal((await api.get("/api/enquiries", { token: w.teacher1.token })).status, 403);
    assert.equal((await api.get("/api/fees/invoices", { token: w.adminA })).status, 403);
    assert.equal((await api.get("/api/fees/invoices", { token: w.s1.token })).status, 403);
    // Another academy keeps its own switches.
    assert.equal((await api.get("/api/fees/invoices", { token: w.adminB })).status, 200);

    const me = (await api.get("/api/auth/me", { token: w.adminA })).body;
    assert.equal(me.organizationId.features.crm, false);
    assert.equal(me.organizationId.features.fees, false);
    assert.deepEqual([...me.organizationId.lockedFeatures].sort(), ["crm", "fees"]);
  });

  test("the organization's admin can't switch a locked feature back on, but keeps their other switches", async () => {
    const crm = await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { crm: true } } });
    assert.equal(crm.status, 403);
    assert.match(crm.body.message, /platform administrator/);
    assert.equal((await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { fees: true } } })).status, 403);
    // The Chat switch used to resend every feature from the admin's stale copy. It no longer can undo the lock.
    assert.equal((await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { departments: false } } })).status, 200);
    assert.equal((await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { departments: true } } })).status, 200);
    assert.equal((await api.get("/api/enquiries", { token: w.adminA })).status, 403);
    // Switching a locked feature off again is harmless.
    assert.equal((await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { crm: false } } })).status, 200);
  });

  test("switching them back on restores access, with the data intact", async () => {
    assert.equal((await api.put(orgUrl(), { token: w.superToken, body: { features: { crm: true, fees: true } } })).status, 200);
    assert.equal((await api.get("/api/fees/invoices", { token: w.adminA })).status, 200);
    const leads = await api.get("/api/enquiries", { token: w.adminA });
    assert.equal(leads.status, 200);
    assert.ok(leads.body.enquiries.some((l) => l._id === keptLead._id), "lead created before the switch-off is still there");
    const me = (await api.get("/api/auth/me", { token: w.adminA })).body;
    assert.deepEqual(me.organizationId.lockedFeatures, []);
    // Unlocked again, the admin may manage it themselves.
    assert.equal((await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { crm: true } } })).status, 200);
  });
});

describe("ticket ownership: A raises, B -> C -> D", () => {
  let ticket;
  const url = () => `/api/tickets/${ticket._id}`;
  const open = (token) => api.get(url(), { token });
  const inbox = async (token) => (await api.get("/api/tickets?limit=100", { token })).body.tickets.map((t) => t._id);

  test("Mr A raises a ticket and assigns it to Mr B, who is told", async () => {
    const res = await api.post("/api/tickets", { token: mrA.token, body: { subject: "Laptop will not boot", description: "Black screen since this morning", agentId: mrB.user._id } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    ticket = res.body;
    assert.equal(String(ticket.agentId), mrB.user._id);
    assert.ok((await titles(mrB.token)).includes(`New ticket ${ticket.ticketKey}`));
    assert.ok((await inbox(mrB.token)).includes(ticket._id));
  });

  test("any active staff member can be given a ticket, nobody outside the organization can", async () => {
    // Tickets are compulsory, so a colleague with no switches ticked can still be the assignee.
    const res = await api.post("/api/tickets", { token: mrA.token, body: { subject: "x", description: "y", agentId: noTickets.user._id } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.agentId, noTickets.user._id);
    const outside = await api.post("/api/tickets", { token: mrA.token, body: { subject: "x", description: "y", agentId: w.s1.user._id } });
    assert.equal(outside.status, 400);
  });

  test("Mr B opens and works it: reply, note, mention, priority", async () => {
    const view = await open(mrB.token);
    assert.equal(view.status, 200);
    assert.equal(view.body.permissions.manage, true);

    assert.equal((await api.post(`${url()}/replies`, { token: mrB.token, body: { body: `Looking at it now @${mrA.user.username}` } })).status, 201);
    const aTitles = await titles(mrA.token);
    assert.ok(aTitles.includes(`New reply on ${ticket.ticketKey}`));
    assert.ok(aTitles.includes(`You were mentioned on ${ticket.ticketKey}`));

    // A note names Mr C, who can't see the ticket yet: no mention reaches them, and Mr A never sees the note.
    assert.equal((await api.post(`${url()}/replies`, { token: mrB.token, body: { body: `Disk check failed, ask @${mrC.user.username}`, isNote: "true" } })).status, 201);
    assert.ok(!(await titles(mrC.token)).includes(`You were mentioned on ${ticket.ticketKey}`));
    const aView = await open(mrA.token);
    assert.ok(aView.body.events.some((e) => e.kind === "comment" && /Looking at it now/.test(e.body)));
    assert.ok(!aView.body.events.some((e) => e.kind === "note"));

    assert.equal((await api.put(url(), { token: mrB.token, body: { priority: "high" } })).status, 200);
    assert.ok((await titles(mrA.token)).includes(`${ticket.ticketKey} priority is now high`));
  });

  test("Mr B transfers to Mr C: C owns it and is told; B loses it", async () => {
    const res = await api.post(`${url()}/assign`, { token: mrB.token, body: { agentId: mrC.user._id, reason: "Needs hardware team" } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(String(res.body.agentId), mrC.user._id);
    assert.ok((await titles(mrC.token)).includes(`${ticket.ticketKey} transferred to you`));
    assert.ok((await inbox(mrC.token)).includes(ticket._id));

    assert.equal((await open(mrB.token)).status, 404);
    assert.ok(!(await inbox(mrB.token)).includes(ticket._id));
    assert.equal((await api.post(`${url()}/replies`, { token: mrB.token, body: { body: "still here?" } })).status, 404);
    assert.equal((await api.post(`${url()}/assign`, { token: mrB.token, body: { agentId: mrB.user._id } })).status, 404);
  });

  test("Mr C transfers to Mr D, who resolves; Mr A is told and can reopen", async () => {
    assert.equal((await api.post(`${url()}/assign`, { token: mrC.token, body: { agentId: mrD.user._id, reason: "D is on site" } })).status, 200);
    assert.equal((await open(mrC.token)).status, 404);
    assert.equal((await open(mrD.token)).body.permissions.manage, true);

    assert.equal((await api.post(`${url()}/status`, { token: mrD.token, body: { status: "resolved" } })).status, 200);
    assert.ok((await titles(mrA.token)).includes(`${ticket.ticketKey} resolved`));
    assert.equal((await api.post(`${url()}/reopen`, { token: mrA.token })).status, 200);
    assert.ok((await titles(mrD.token)).includes(`${ticket.ticketKey} reopened`));
    assert.equal((await api.post(`${url()}/status`, { token: mrD.token, body: { status: "resolved" } })).status, 200);
  });

  test("the manager sees the team's ticket; another manager and the outsider don't", async () => {
    assert.ok((await inbox(w.manager.token)).includes(ticket._id));
    assert.equal((await open(w.manager.token)).status, 200);
    assert.ok(!(await inbox(otherManager.token)).includes(ticket._id));
    assert.equal((await open(otherManager.token)).status, 404);
    assert.equal((await open(outsider.token)).status, 404);

    const theirs = (await api.post("/api/tickets", { token: outsider.token, body: { subject: "Outsider issue", description: "Not the team's" } })).body;
    assert.ok(!(await inbox(w.manager.token)).includes(theirs._id));
    assert.ok((await inbox(otherManager.token)).includes(theirs._id));
  });

  test("the admin sees the full, unchanged transfer history", async () => {
    const { events } = (await open(w.adminC)).body;
    const transfers = events.filter((e) => e.kind === "assignment");
    assert.equal(transfers.length, 2);
    const [first, second] = transfers;
    assert.equal(String(first.meta.from.agentId), mrB.user._id);
    assert.equal(String(first.meta.to.agentId), mrC.user._id);
    assert.equal(first.meta.transferReason, "Needs hardware team");
    assert.equal(first.meta.fromName, "Emp Two");
    assert.equal(first.meta.toName, "Mr C");
    assert.ok(first.meta.statusBefore && first.meta.statusAfter);
    assert.equal(first.actorId ? String(first.actorId) : mrB.user._id, mrB.user._id);
    assert.equal(String(second.meta.to.agentId), mrD.user._id);
    for (const kind of ["created", "comment", "note", "update", "status", "reopened"]) assert.ok(events.some((e) => e.kind === kind), `history has ${kind}`);
  });

  test("other organizations can't reach it by id", async () => {
    assert.equal((await open(w.adminA)).status, 404);
    assert.equal((await open(w.adminB)).status, 404);
    assert.equal((await open(w.studentB.token)).status, 403, "students have no Tickets");
  });

  describe("attachments", { skip: !hasCloudinary() }, () => {
    test("an attachment follows the ticket's owner, not its past owners", async () => {
      const form = new FormData();
      form.append("body", "Photo of the error");
      form.append("files", new Blob([Buffer.from("%PDF-1.4 test")], { type: "application/pdf" }), "error.pdf");
      const event = (await api.post(`${url()}/replies`, { token: mrD.token, form })).body;
      const file = `${url()}/attachments/${event.attachments[0]._id}`;
      assert.equal((await api.get(file, { token: mrA.token })).status, 200);
      assert.equal((await api.get(file, { token: mrD.token })).status, 200);
      assert.equal((await api.get(file, { token: mrB.token })).status, 404);
      assert.equal((await api.get(file, { token: w.adminA })).status, 404);
    });
  });
});

describe("lead ownership: A -> B -> manager", () => {
  let lead;
  const url = () => `/api/enquiries/${lead._id}`;
  const open = (token) => api.get(url(), { token });
  const inbox = async (token) => (await api.get("/api/enquiries?limit=100", { token })).body.enquiries.map((l) => l._id);

  test("Employee A receives a lead and is told", async () => {
    const res = await api.post("/api/enquiries", { token: w.adminC, body: { name: "Customer Lead", phone: "9200000001", assignedTo: mrA.user._id } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    lead = res.body;
    assert.ok((await inbox(mrA.token)).includes(lead._id));
    assert.ok((await titles(mrA.token)).includes("Enquiry assigned to you"));
  });

  test("A edits the customer, records a call and makes it hot", async () => {
    assert.equal((await api.put(url(), { token: mrA.token, body: { name: "Customer Lead Updated", phone: "9200000002" } })).status, 200);
    assert.equal((await api.post(`${url()}/notes`, { token: mrA.token, body: { body: "Spoke to customer, interested", kind: "call", outcome: "connected" } })).status, 201);
    const hot = await api.put(url(), { token: mrA.token, body: { status: "answered", nextFollowUpDate: "2030-01-15" } });
    assert.equal(hot.status, 200);
    assert.equal(hot.body.stage, "hot");
    const saved = (await open(mrA.token)).body;
    assert.equal(saved.name, "Customer Lead Updated");
    assert.equal(saved.phone, "9200000002");
    assert.ok(saved.notes.some((n) => n.kind === "call" && n.outcome === "connected"));
  });

  test("A transfers only with permission, then the lead moves to B, who is told", async () => {
    assert.equal((await api.put(url(), { token: mrA.token, body: { assignedTo: mrB.user._id } })).status, 403);
    assert.equal((await grant(mrA.user._id, { crmTransfer: true })).status, 200);
    const moved = await api.put(url(), { token: mrA.token, body: { assignedTo: mrB.user._id, transferReason: "B speaks the customer's language" } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.ok((await titles(mrB.token)).includes("Lead transferred to you"));
    assert.ok((await inbox(mrB.token)).includes(lead._id));
  });

  test("A, the previous owner, can no longer see or touch it", async () => {
    assert.equal((await open(mrA.token)).status, 404);
    assert.ok(!(await inbox(mrA.token)).includes(lead._id));
    assert.equal((await api.post(`${url()}/notes`, { token: mrA.token, body: { body: "sneaky" } })).status, 404);
    assert.equal((await api.put(url(), { token: mrA.token, body: { assignedTo: mrA.user._id } })).status, 404);
  });

  test("B works it after signing in again, then hands it to the manager", async () => {
    const again = (await login(api, mrB.user.username, mrB.password)).token;
    assert.equal((await api.post(`${url()}/notes`, { token: again, body: { body: "Sent the brochure", kind: "discussion" } })).status, 201);
    assert.equal((await grant(mrB.user._id, { crmTransfer: true })).status, 200);
    assert.equal((await api.put(url(), { token: again, body: { assignedTo: w.manager.user._id } })).status, 200);
    assert.ok((await titles(w.manager.token)).includes("Lead transferred to you"));
    assert.equal((await open(again)).status, 404);
  });

  test("the manager sees the team's leads only", async () => {
    const theirs = (await api.post("/api/enquiries", { token: w.adminC, body: { name: "Outsider Lead", phone: "9200000009", assignedTo: outsider.user._id } })).body;
    const managerInbox = await inbox(w.manager.token);
    assert.ok(managerInbox.includes(lead._id));
    assert.ok(!managerInbox.includes(theirs._id));
    assert.equal((await api.get(`/api/enquiries/${theirs._id}`, { token: w.manager.token })).status, 404);
  });

  test("the admin sees the whole history with each transfer recorded", async () => {
    const { notes } = (await open(w.adminC)).body;
    const transfers = notes.filter((n) => n.kind === "assigned");
    assert.equal(transfers.length, 2);
    const [first, second] = transfers;
    assert.equal(String(first.fromUserId), mrA.user._id);
    assert.equal(String(first.toUserId), mrB.user._id);
    assert.equal(first.reason, "B speaks the customer's language");
    assert.equal(first.statusBefore, "answered");
    assert.equal(first.statusAfter, "answered");
    assert.equal(String(first.authorId), mrA.user._id);
    assert.match(first.body, /Transferred from Emp One to Emp Two\. Reason:/);
    assert.equal(String(second.toUserId), w.manager.user._id);
    for (const kind of ["call", "status", "followup", "discussion"]) assert.ok(notes.some((n) => n.kind === kind), `history has ${kind}`);
  });

  test("transfer records can't be edited", async () => {
    const { notes } = (await open(w.adminC)).body;
    const record = notes.find((n) => n.kind === "assigned");
    const res = await api.put(`${url()}/notes/${record._id}`, { token: w.adminC, body: { body: "rewritten" } });
    assert.ok(res.status >= 400 && res.status < 500, `refused, got ${res.status}`);
    const after = (await open(w.adminC)).body.notes.find((n) => n._id === record._id);
    assert.equal(after.body, record.body);
  });

  test("other organizations can't reach it", async () => {
    assert.equal((await open(w.adminA)).status, 404);
  });
});
