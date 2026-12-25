// The public /raise-ticket intake: no login, tickets land on the configured assignee, bad input is refused.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
// The browser sends the allowed front-end origin; the organization is found from the page it came from.
const ORIGIN = "https://help-ptest.example.com/raise-ticket";

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  // The organization's portal hostname is how an anonymous request finds its organization.
  const conn = await mongoose.createConnection(server.uri).asPromise();
  try {
    const me = (await api.get("/api/auth/me", { token: w.adminA })).body;
    const res = await conn.db.collection("organizations").updateOne({ _id: new mongoose.Types.ObjectId(me.organizationId._id) }, { $set: { domain: "help-ptest.example.com", "features.tickets": true } });
    assert.equal(res.matchedCount, 1);
  } finally { await conn.close(); }
});
after(async () => { if (server) await server.stop(); });

const submit = (fields, origin = ORIGIN) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return api.post("/api/public/tickets", { form, headers: { Origin: "http://localhost:3000", Referer: origin } });
};
const good = { name: "Rina Patel", email: "Rina.Patel@gmail.com", phone: "9876543210", subject: "Cannot see my result", description: "Please check my result." };

test("an outsider's ticket is created without a login and lands unassigned until an assignee is configured", async () => {
  const res = await submit(good);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.match(res.body.ticketKey, /\d/);
  const { body } = await api.get(`/api/tickets?q=${encodeURIComponent("Cannot see my result")}`, { token: w.adminA });
  const t = (body.tickets || body).find((x) => x.ticketKey === res.body.ticketKey);
  assert.ok(t, "the admin sees it");
  assert.equal(t.requesterEmail, "rina.patel@gmail.com");
  assert.equal(t.requesterName, "Rina Patel");
  assert.ok(!t.requesterId && !t.agentId, "no account, and nobody picked yet");
});

test("with a default assignee configured, the ticket is assigned to them and the history says so", async () => {
  const cfg = await api.put("/api/tickets/settings/config", { token: w.adminA, body: { publicIntakeAgentId: w.teacher1.user._id } });
  assert.equal(cfg.status, 200, JSON.stringify(cfg.body));
  const res = await submit({ ...good, subject: "Fee receipt missing" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const list = (await api.get(`/api/tickets?q=${encodeURIComponent("Fee receipt missing")}`, { token: w.adminA })).body;
  const t = (list.tickets || list).find((x) => x.ticketKey === res.body.ticketKey);
  assert.equal(String(t.agentId?._id || t.agentId), String(w.teacher1.user._id));
  const detail = (await api.get(`/api/tickets/${t._id}`, { token: w.adminA })).body;
  const created = detail.events.find((e) => e.kind === "created");
  assert.equal(created?.meta?.assignment, "default_agent");
});

test("bad input, an unknown domain and a disguised file are refused", async () => {
  assert.equal((await submit({ ...good, email: "not-an-email" })).status, 400);
  assert.equal((await submit({ ...good, subject: "" })).status, 400);
  assert.equal((await submit(good, "https://nobody.example.org/raise-ticket")).status, 404);
  const form = new FormData();
  for (const [k, v] of Object.entries(good)) form.append(k, v);
  form.append("files", new Blob(["<script>alert(1)</script>"], { type: "application/pdf" }), "x.pdf");
  assert.equal((await api.post("/api/public/tickets", { form, headers: { Origin: "http://localhost:3000", Referer: ORIGIN } })).status, 400);
});
