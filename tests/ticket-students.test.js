// Students have no Tickets: they can't open, raise, reply to or update any ticket, through the
// page or the API, and they are never offered or accepted as assignees, agents or copies.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let staffTicket; // raised by teacher1

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const raise = (token, body) => api.post("/api/tickets", { token, body: { subject: "Projector broken", description: "Room 4 projector shows no image", urgency: "medium", impact: "low", ...body } });

describe("students and tickets", () => {
  test("a student is refused everywhere in Tickets, and their permissions say so", async () => {
    const res = await raise(w.teacher1.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    staffTicket = res.body;
    const refused = [
      api.get("/api/tickets", { token: w.s1.token }),
      raise(w.s1.token),
      api.get("/api/tickets/meta", { token: w.s1.token }),
      api.get("/api/tickets/people?q=Tea", { token: w.s1.token }),
      api.get(`/api/tickets/${staffTicket._id}`, { token: w.s1.token }),
      api.post(`/api/tickets/${staffTicket._id}/replies`, { token: w.s1.token, body: { body: "Me too" } }),
      api.put(`/api/tickets/${staffTicket._id}`, { token: w.s1.token, body: { subject: "Changed" } }),
      api.get("/api/tickets/views", { token: w.s1.token }),
    ];
    for (const r of await Promise.all(refused)) {
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.equal(r.body.message, "Tickets are not available to students");
    }
    assert.equal((await api.get("/api/auth/me", { token: w.s1.token })).body.permissions.tickets, false);
    assert.equal((await api.get("/api/auth/me", { token: w.teacher1.token })).body.permissions.tickets, true);
  });

  test("the assignee list holds every non-student, Member accounts included, and never a student", async () => {
    const member = await createUser(api, w.adminA, { username: `tm${w.tag}`, firstName: "Mem", lastName: "Ber", role: "member" }, { tools: false });
    const meta = await api.get("/api/tickets/meta", { token: w.teacher1.token });
    assert.equal(meta.status, 200, JSON.stringify(meta.body));
    const ids = meta.body.assignees.map((p) => p._id);
    assert.ok(![w.s1.user._id, w.s2.user._id].some((id) => ids.includes(id)), "no students");
    assert.ok([w.teacher2.user._id, member.user._id].every((id) => ids.includes(id)), "teachers and Member accounts");

    // A Member account is assigned a ticket and works it: open, reply, change status.
    assert.equal((await api.post(`/api/tickets/${staffTicket._id}/assign`, { token: w.adminA, body: { agentId: member.user._id } })).status, 200);
    assert.equal((await api.get(`/api/tickets/${staffTicket._id}`, { token: member.token })).status, 200);
    assert.equal((await api.post(`/api/tickets/${staffTicket._id}/replies`, { token: member.token, body: { body: "On it" } })).status, 201);
    const raised = await raise(member.token, { subject: "Member's own" });
    assert.equal(raised.status, 201, "a Member account raises tickets too");
  });

  test("students can't be made agents, assignees or copies, by anyone", async () => {
    assert.equal((await api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: `G${w.tag}`, memberIds: [w.s2.user._id] } })).status, 400);
    assert.equal((await api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: `G2${w.tag}`, leadId: w.s2.user._id } })).status, 400);
    assert.equal((await api.post(`/api/tickets/${staffTicket._id}/assign`, { token: w.adminA, body: { agentId: w.s2.user._id } })).status, 400);
    assert.equal((await api.post("/api/tickets/settings/categories", { token: w.adminA, body: { name: `C${w.tag}`, agentId: w.s2.user._id } })).status, 400);
    assert.equal((await api.put(`/api/tickets/${staffTicket._id}`, { token: w.adminA, body: { cc: [w.s2.user._id] } })).status, 400);
    assert.equal((await raise(w.teacher1.token, { agentId: w.s1.user._id })).status, 400, "not as the assignee of a new ticket either");
    const staff = await api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: `G3${w.tag}`, memberIds: [w.teacher1.user._id] } });
    assert.equal(staff.status, 201, JSON.stringify(staff.body));
  });

  test("another organization never reaches these tickets", async () => {
    assert.equal((await api.get(`/api/tickets/${staffTicket._id}`, { token: w.adminB })).status, 404);
  });
});
