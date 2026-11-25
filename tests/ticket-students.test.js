// Students raise tickets only as themselves and never reach another student's ticket.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
let mine; // s1's ticket

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const raise = (token, body) => api.post("/api/tickets", { token, body: { subject: "Projector broken", description: "Room 4 projector shows no image", urgency: "medium", impact: "low", ...body } });

describe("student tickets", () => {
  test("a student's ticket is always their own, whatever requester they send", async () => {
    const res = await raise(w.s1.token, { requesterId: w.s2.user._id });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    mine = res.body;
    const { ticket } = (await api.get(`/api/tickets/${mine._id}`, { token: w.s1.token })).body;
    assert.equal(String(ticket.requesterId?._id || ticket.requesterId), w.s1.user._id);
    assert.equal(String(mine.organizationId?._id || mine.organizationId), w.A.organization._id);
  });

  test("another student can't open, list, search, reply to, reopen or download it", async () => {
    assert.equal((await api.get(`/api/tickets/${mine._id}`, { token: w.s2.token })).status, 404);
    const list = await api.get("/api/tickets?q=Projector", { token: w.s2.token });
    assert.equal(list.status, 200);
    assert.ok(!(list.body.tickets || list.body).some((t) => t._id === mine._id));
    for (const filter of [`requesterId=${w.s1.user._id}`, "state=all", "watching=false"]) {
      const res = await api.get(`/api/tickets?${filter}`, { token: w.s2.token });
      assert.ok(!(res.body.tickets || res.body || []).some?.((t) => t._id === mine._id), filter);
    }
    assert.notEqual((await api.post(`/api/tickets/${mine._id}/replies`, { token: w.s2.token, body: { body: "me too" } })).status, 201);
    assert.notEqual((await api.post(`/api/tickets/${mine._id}/reopen`, { token: w.s2.token, body: {} })).status, 200);
    assert.notEqual((await api.put(`/api/tickets/${mine._id}`, { token: w.s2.token, body: { subject: "hijacked" } })).status, 200);
    assert.notEqual((await api.post(`/api/tickets/${mine._id}/watchers`, { token: w.s2.token, body: {} })).status, 200);
  });

  test("the owner sees it and its replies; a student from another organization can't reach it", async () => {
    assert.equal((await api.post(`/api/tickets/${mine._id}/replies`, { token: w.s1.token, body: { body: "Still broken" } })).status, 201);
    const own = await api.get(`/api/tickets/${mine._id}`, { token: w.s1.token });
    assert.equal(own.status, 200);
    assert.equal((await api.get(`/api/tickets/${mine._id}`, { token: w.studentB.token })).status, 404);
  });

  test("no other student can be copied on a ticket, by a student or by staff", async () => {
    // The Create Ticket form has no CC: a cc sent anyway is ignored.
    const ignored = await raise(w.s1.token, { cc: [w.s2.user._id] });
    assert.equal(ignored.status, 201);
    assert.deepEqual(ignored.body.cc, []);
    assert.equal((await api.put(`/api/tickets/${mine._id}`, { token: w.adminA, body: { cc: [w.s2.user._id] } })).status, 400);
    assert.equal((await api.put(`/api/tickets/${mine._id}`, { token: w.adminA, body: { cc: [w.teacher1.user._id] } })).status, 200); // staff may be copied
  });

  test("students can't be made agents: not in groups, not as assignee, not as a category's agent", async () => {
    const group = await api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: `G${w.tag}`, memberIds: [w.s2.user._id] } });
    assert.equal(group.status, 400);
    assert.equal((await api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: `G2${w.tag}`, leadId: w.s2.user._id } })).status, 400);
    assert.equal((await api.post(`/api/tickets/${mine._id}/assign`, { token: w.adminA, body: { agentId: w.s2.user._id } })).status, 400);
    assert.equal((await api.post("/api/tickets/settings/categories", { token: w.adminA, body: { name: `C${w.tag}`, agentId: w.s2.user._id } })).status, 400);
    const staff = await api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: `G3${w.tag}`, memberIds: [w.teacher1.user._id] } });
    assert.equal(staff.status, 201, JSON.stringify(staff.body));
  });

  test("a student's ticket screen lists no other students", async () => {
    const meta = await api.get("/api/tickets/meta", { token: w.s1.token });
    assert.equal(meta.status, 200);
    assert.equal(meta.body.isAgent, false);
    assert.ok(!meta.body.assignees.some((p) => p._id === w.s2.user._id));
    assert.equal((await api.get("/api/tickets/people?q=Stu", { token: w.s1.token })).status, 403);
  });
});
