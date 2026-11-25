const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
let Organization;

const KEY = "AIzaTestKey_0123456789abcdefXYZ9";
const words = (n, word = "ticket") => Array.from({ length: n }, () => word).join(" ");
const KNOWLEDGE = `To raise a ticket open Tickets, click New Ticket, enter the subject and description, choose a priority and click Submit. ${words(90, "help")}`;

before(async () => {
  server = await startServer({ AI_PROVIDER: "fake", ASSISTANT_RATE_LIMIT: "60" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  Organization = require("../models/Organization");
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

const setup = (token) => api.get("/api/assistant/admin/setup", { token });
const saveKey = (token, apiKey) => api.put("/api/assistant/admin/setup/key", { token, body: { apiKey } });
const saveKnowledge = (token, knowledge) => api.put("/api/assistant/admin/setup/knowledge", { token, body: { knowledge } });

test("only an organization admin can open or change the setup", async () => {
  for (const token of [w.superToken, w.teacher1.token, w.manager.token, w.s1.token]) {
    assert.equal((await setup(token)).status, 403);
    assert.equal((await saveKey(token, KEY)).status, 403);
    assert.equal((await saveKnowledge(token, KNOWLEDGE)).status, 403);
  }
});

test("a key Google rejects, or one that isn't a key, is refused", async () => {
  assert.equal((await saveKey(w.adminA, "short")).status, 400);
  assert.equal((await saveKey(w.adminA, "has a space in it 0123456789")).status, 400);
  const rejected = await saveKey(w.adminA, `invalid${KEY}`);
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.message, /did not accept/);
  assert.equal((await setup(w.adminA)).body.hasKey, false);
});

test("the key is stored encrypted and never returned", async () => {
  const res = await saveKey(w.adminA, KEY);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.hasKey, true);
  assert.equal(res.body.keyHint, KEY.slice(-4));
  assert.ok(!JSON.stringify(res.body).includes(KEY));
  assert.ok(!JSON.stringify((await setup(w.adminA)).body).includes(KEY));

  const stored = await Organization.findById(w.A.organization._id).select("+assistant.apiKey").lean();
  assert.ok(stored.assistant.apiKey && !stored.assistant.apiKey.includes(KEY));
  // Signing in populates the organization: neither the key nor the knowledge rides along.
  const me = await api.get("/api/auth/me", { token: w.teacher1.token });
  assert.ok(!JSON.stringify(me.body).includes(stored.assistant.apiKey));
  assert.equal(me.body.organizationId?.assistant?.apiKey, undefined);
});

test("product knowledge must be 100 to 3,500 words", async () => {
  const short = await saveKnowledge(w.adminA, words(99));
  assert.equal(short.status, 400);
  assert.match(short.body.message, /100 to 3,500 words\. It is 99/);
  assert.equal((await saveKnowledge(w.adminA, words(3501))).status, 400);
  assert.equal((await saveKnowledge(w.adminA, words(100))).status, 200);
  assert.equal((await saveKnowledge(w.adminA, words(3500, "a"))).status, 200);
});

test("saved knowledge can be updated and answers come from it", async () => {
  const res = await saveKnowledge(w.adminA, KNOWLEDGE);
  assert.equal(res.status, 200);
  assert.equal(res.body.knowledge, KNOWLEDGE);
  assert.ok(res.body.knowledgeUpdatedAt);

  const asked = await api.post("/api/assistant/messages", { token: w.teacher1.token, body: { message: "How do I raise a ticket?" } });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.match(asked.body.message.content, /click New Ticket/);
  assert.equal(asked.body.message.answered, true);
});

test("Test Connection checks the saved key with Google", async () => {
  const ok = await api.post("/api/assistant/admin/setup/test", { token: w.adminA, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.match(ok.body.message, /Connected/);
  assert.ok(!JSON.stringify(ok.body).includes(KEY));
  // A company whose admin has saved no key gets a clear message, not a guess.
  const none = await api.post("/api/assistant/admin/setup/test", { token: w.adminC, body: {} });
  assert.equal(none.status, 400);
  assert.match(none.body.message, /No key is saved/);
  assert.equal((await api.post("/api/assistant/admin/setup/test", { token: w.superToken, body: {} })).status, 403);
});

test("one organization's knowledge never reaches another", async () => {
  const other = await api.post("/api/assistant/messages", { token: w.studentB.token, body: { message: "How do I raise a ticket?" } });
  assert.equal(other.status, 201);
  assert.ok(!other.body.message.content.includes("click New Ticket"));
});
