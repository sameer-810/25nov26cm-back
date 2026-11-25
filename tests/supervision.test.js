const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser, hasCloudinary } = require("./helpers");

let server;
let api;
let w;
let mg2;
const leads = { e1: [], e2: [], none: [] };
const tickets = { e1: [], e2: [] };

async function ok(promise, status = 200) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
}
const status = async (promise) => (await promise).status;
const get = (route, token) => api.get(route, { token });
const post = (route, token, body) => api.post(route, { token, body });
const put = (route, token, body) => api.put(route, { token, body });
const ids = (list) => list.map((x) => x._id).sort();

// Company C: manager mg supervises e1, a second manager mg2 supervises e2.
before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  mg2 = await createUser(api, w.adminC, { username: `mgb${w.tag}`, firstName: "Man", lastName: "Two", role: "manager" });
  await ok(put("/api/tool-access", w.adminC, { updates: [{ userId: w.e1.user._id, managerId: w.manager.user._id }, { userId: w.e2.user._id, managerId: mg2.user._id }] }));

  let n = 0;
  const lead = async (assignedTo) => (await ok(post("/api/enquiries", w.adminC, { name: `Lead ${n}`, phone: `92000000${String(n++).padStart(2, "0")}`, ...(assignedTo ? { assignedTo } : {}) }), 201));
  for (let i = 0; i < 2; i += 1) leads.e1.push(await lead(w.e1.user._id));
  for (let i = 0; i < 4; i += 1) leads.e2.push(await lead(w.e2.user._id));
  leads.none.push(await lead(null));

  const raise = (token, subject) => ok(post("/api/tickets", token, { subject, description: "Needs help" }), 201);
  for (let i = 0; i < 2; i += 1) tickets.e1.push(await raise(w.e1.token, `A ${i}`));
  for (let i = 0; i < 4; i += 1) tickets.e2.push(await raise(w.e2.token, `B ${i}`));
});

after(async () => {
  if (server) await server.stop();
});

describe("CRM: each person sees their own leads", () => {
  test("employee A sees only their two leads and employee B only their four", async () => {
    const a = await ok(get("/api/enquiries", w.e1.token));
    const b = await ok(get("/api/enquiries", w.e2.token));
    assert.deepEqual(ids(a.enquiries), ids(leads.e1));
    assert.deepEqual(ids(b.enquiries), ids(leads.e2));
    assert.equal(await status(get(`/api/enquiries/${leads.e2[0]._id}`, w.e1.token)), 404);
    assert.equal(await status(put(`/api/enquiries/${leads.e2[0]._id}`, w.e1.token, { status: "answered" })), 404);
    assert.equal(await status(post(`/api/enquiries/${leads.e2[0]._id}/notes`, w.e1.token, { body: "x" })), 404);
    // A search or an assignee filter can't widen a telecaller's view.
    assert.equal((await ok(get(`/api/enquiries?q=Lead&assignedTo=${w.e2.user._id}`, w.e1.token))).total, 2);
  });

  test("employees work their own leads: details, notes, calls, status and follow-ups", async () => {
    const id = leads.e1[0]._id;
    await ok(put(`/api/enquiries/${id}`, w.e1.token, { name: "Lead Renamed", status: "answered", nextFollowUpDate: "2026-12-01" }));
    await ok(post(`/api/enquiries/${id}/notes`, w.e1.token, { body: "Called", kind: "call", outcome: "connected" }), 201);
    const detail = await ok(get(`/api/enquiries/${id}`, w.e1.token));
    assert.deepEqual(detail.notes.map((n) => n.kind).sort(), ["call", "followup", "status"]);
  });

  test("a manager sees their team's leads and unassigned ones, never another team's", async () => {
    const mine = await ok(get("/api/enquiries?limit=50", w.manager.token));
    assert.deepEqual(ids(mine.enquiries), ids([...leads.e1, ...leads.none]));
    const other = await ok(get("/api/enquiries?limit=50", mg2.token));
    assert.deepEqual(ids(other.enquiries), ids([...leads.e2, ...leads.none]));
    assert.equal(await status(get(`/api/enquiries/${leads.e2[0]._id}`, w.manager.token)), 404);
    assert.equal((await ok(get(`/api/enquiries?assignedTo=${w.e2.user._id}`, w.manager.token))).total, 0);
    const report = await ok(get("/api/enquiries/report", w.manager.token));
    assert.ok(!report.byAssignee.some((row) => String(row.assignedTo) === String(w.e2.user._id)));
    const exported = await api.get("/api/enquiries/export", { token: w.manager.token });
    assert.ok(!exported.raw.toString("utf8").includes("Lead 3"));
    const staff = await ok(get("/api/enquiries/staff", w.manager.token));
    assert.deepEqual(staff.map((p) => p._id).sort(), [w.manager.user._id, w.e1.user._id].sort());
  });

  test("a manager assigns leads only inside their team; the admin sees and assigns everything", async () => {
    assert.equal(await status(put(`/api/enquiries/${leads.none[0]._id}`, w.manager.token, { assignedTo: w.e2.user._id })), 403);
    await ok(put(`/api/enquiries/${leads.none[0]._id}`, w.manager.token, { assignedTo: w.e1.user._id }));
    assert.equal((await ok(get("/api/enquiries?limit=50", w.adminC))).total, 7);
    await ok(put(`/api/enquiries/${leads.none[0]._id}`, w.adminC, { assignedTo: w.e2.user._id }));
  });

  test("a telecaller transfers a lead only with the transfer permission", async () => {
    const id = leads.e1[1]._id;
    assert.equal(await status(put(`/api/enquiries/${id}`, w.e1.token, { assignedTo: w.e2.user._id })), 403);
    assert.equal(await status(get("/api/enquiries/staff", w.e1.token)), 403);
    await ok(put("/api/tool-access", w.adminC, { updates: [{ userId: w.e1.user._id, crmTransfer: true }] }));
    assert.equal(await status(get("/api/enquiries/staff", w.e1.token)), 200);
    assert.equal(await status(put(`/api/enquiries/${id}`, w.e1.token, { assignedTo: "" })), 400);
    await ok(put(`/api/enquiries/${id}`, w.e1.token, { assignedTo: w.e2.user._id }));
    assert.equal(await status(get(`/api/enquiries/${id}`, w.e1.token)), 404);
    assert.equal(await status(get(`/api/enquiries/${id}`, w.e2.token)), 200);
  });

  test("no one reaches another organization's leads", async () => {
    assert.equal(await status(get(`/api/enquiries/${leads.e1[0]._id}`, w.adminA)), 404);
  });
});

describe("Tickets: each person sees their own tickets", () => {
  test("employee A sees only their two tickets and employee B only their four", async () => {
    const a = await ok(get("/api/tickets", w.e1.token));
    const b = await ok(get("/api/tickets", w.e2.token));
    assert.deepEqual(ids(a.tickets), ids(tickets.e1));
    assert.deepEqual(ids(b.tickets), ids(tickets.e2));
    assert.ok([403, 404].includes(await status(get(`/api/tickets/${tickets.e2[0]._id}`, w.e1.token))));
    assert.ok([403, 404].includes(await status(post(`/api/tickets/${tickets.e2[0]._id}/replies`, w.e1.token, { body: "peek" }))));
  });

  test("a group's members see its unassigned queue, but not a colleague's assigned ticket", async () => {
    const group = await ok(post("/api/tickets/settings/groups", w.adminC, { name: `Desk ${w.tag}`, memberIds: [w.e1.user._id, w.e2.user._id] }), 201);
    const queued = await ok(post("/api/tickets", w.adminC, { subject: "Queue", description: "For the desk", groupId: group._id }), 201);
    await ok(post(`/api/tickets/${queued._id}/assign`, w.adminC, { groupId: group._id, agentId: "" }));
    const seen = async (token) => (await ok(get("/api/tickets?limit=100", token))).tickets.some((t) => t._id === queued._id);
    assert.equal(await seen(w.e1.token), true);
    await ok(post(`/api/tickets/${queued._id}/assign`, w.adminC, { agentId: w.e2.user._id }));
    assert.equal(await seen(w.e1.token), false);
    assert.equal(await seen(w.e2.token), true);
  });

  test("a manager sees and works their team's tickets, never another team's", async () => {
    const list = await ok(get("/api/tickets?limit=100", w.manager.token));
    const listed = list.tickets.map((t) => t._id);
    assert.ok(tickets.e1.every((t) => listed.includes(t._id)));
    assert.ok(!tickets.e2.some((t) => listed.includes(t._id)));
    assert.ok([403, 404].includes(await status(get(`/api/tickets/${tickets.e2[0]._id}`, w.manager.token))));

    const id = tickets.e1[0]._id;
    await ok(put(`/api/tickets/${id}`, w.manager.token, { priority: "high" }));
    await ok(post(`/api/tickets/${id}/status`, w.manager.token, { status: "pending" }));
    await ok(post(`/api/tickets/${id}/replies`, w.manager.token, { body: "On it" }), 201);
    assert.equal(await status(post(`/api/tickets/${id}/assign`, w.manager.token, { agentId: w.e2.user._id })), 403);
    await ok(post(`/api/tickets/${id}/assign`, w.manager.token, { agentId: w.e1.user._id }));
    const detail = await ok(get(`/api/tickets/${id}`, w.manager.token));
    assert.equal(detail.ticket.priority, "high");
    const meta = await ok(get("/api/tickets/meta", w.manager.token));
    assert.ok(meta.isAgent && meta.agents.some((a) => a._id === w.e1.user._id));
    const summary = await ok(get("/api/tickets/reports/summary", w.manager.token));
    assert.ok(summary);
  });

  test("the assigned employee works the ticket the manager gave them", async () => {
    const id = tickets.e1[0]._id;
    await ok(post(`/api/tickets/${id}/status`, w.e1.token, { status: "open" }));
    await ok(post(`/api/tickets/${id}/replies`, w.e1.token, { body: "Done on my side" }), 201);
  });

  test("the admin sees every ticket in the organization, and nothing crosses organizations", async () => {
    const all = await ok(get("/api/tickets?limit=100", w.adminC));
    const listed = all.tickets.map((t) => t._id);
    assert.ok([...tickets.e1, ...tickets.e2].every((t) => listed.includes(t._id)));
    assert.ok([403, 404].includes(await status(get(`/api/tickets/${tickets.e1[0]._id}`, w.adminA))));
  });
});

describe("Per-user permissions from the Organizations page", () => {
  test("the superadmin reads and sets one organization's people, only inside it", async () => {
    assert.equal(await status(get("/api/tool-access", w.superToken)), 400);
    const people = await ok(get(`/api/tool-access?organizationId=${w.A.organization._id}`, w.superToken));
    assert.ok(people.some((p) => p._id === w.teacher1.user._id) && !people.some((p) => p.role === "org_admin"));
    await ok(put("/api/tool-access", w.superToken, { organizationId: w.A.organization._id, updates: [{ userId: w.teacher1.user._id, crm: true, timeTracking: true }] }));
    // A member of another organization can't be changed through this one.
    assert.equal(await status(put("/api/tool-access", w.superToken, { organizationId: w.A.organization._id, updates: [{ userId: w.e1.user._id, crm: true }] })), 400);
  });

  test("only an employee reports to a manager, and only to one in the same organization", async () => {
    assert.equal(await status(put("/api/tool-access", w.adminC, { updates: [{ userId: w.manager.user._id, managerId: mg2.user._id }] })), 400);
    assert.equal(await status(put("/api/tool-access", w.adminC, { updates: [{ userId: w.e1.user._id, managerId: w.e1.user._id }] })), 400);
    assert.equal(await status(put("/api/tool-access", w.adminA, { updates: [{ userId: w.teacher1.user._id, managerId: w.manager.user._id }] })), 400);
  });

  test("employees and managers can't change permissions", async () => {
    assert.equal(await status(get("/api/tool-access", w.manager.token)), 403);
    assert.equal(await status(put("/api/tool-access", w.e1.token, { updates: [{ userId: w.e1.user._id, crm: true }] })), 403);
  });
});

describe("Organization logos", { skip: !hasCloudinary() && "Cloudinary is not configured" }, () => {
  // A 1x1 PNG.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const upload = (route, token) => {
    const form = new FormData();
    form.append("logo", new Blob([png], { type: "image/png" }), "logo.png");
    return api.post(route, { token, form });
  };

  test("each organization keeps its own logo", async () => {
    const academy = await ok(upload(`/api/organizations/${w.A.organization._id}/logo`, w.superToken));
    const company = await ok(upload("/api/organizations/my/logo", w.adminC));
    assert.notEqual(academy.logoUrl, company.logoUrl);
    assert.equal((await ok(get("/api/organizations/my/branding", w.teacher1.token))).logoUrl, academy.logoUrl);
    assert.equal((await ok(get("/api/organizations/my/branding", w.e1.token))).logoUrl, company.logoUrl);
    assert.notEqual((await ok(get("/api/organizations/my/branding", w.studentB.token))).logoUrl, academy.logoUrl);
    assert.equal(await status(upload(`/api/organizations/${w.A.organization._id}/logo`, w.adminC)), 403);
  });
});
