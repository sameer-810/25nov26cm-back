// Each organization's own Gemini setup: key, model, on/off, status, and its share of the platform key.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
const KEY_A = "fake-key-for-academy-a-AAAA";
const KEY_B = "fake-key-for-academy-b-BBBB";

before(async () => {
  server = await startServer({ AI_PROVIDER: "fake", ASSISTANT_RATE_LIMIT: "100", ASSISTANT_PLATFORM_ORG_HOURLY: "3" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const setup = (token) => api.get("/api/assistant/admin/setup", { token });
const ask = (token, message) => api.post("/api/assistant/messages", { token, body: { message } });
const whichKey = async (token) => (await ask(token, "[[whichkey]] which key?")).body.message?.content;

describe("an organization's own Gemini setup", () => {
  test("each organization saves its own key; it is checked, masked and never returned", async () => {
    assert.equal((await api.put("/api/assistant/admin/setup/key", { token: w.adminA, body: { apiKey: "invalid-key-xxxxxxxxxxxxxxx" } })).status, 400);
    const saved = await api.put("/api/assistant/admin/setup/key", { token: w.adminA, body: { apiKey: KEY_A } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.hasKey, true);
    assert.equal(saved.body.keyHint, "AAAA");
    assert.equal(saved.body.lastTest.ok, true);
    assert.equal((await api.put("/api/assistant/admin/setup/key", { token: w.adminB, body: { apiKey: KEY_B } })).status, 200);
    for (const res of [saved, await setup(w.adminA), await api.get("/api/auth/me", { token: w.adminA }), await api.post("/api/assistant/admin/setup/test", { token: w.adminA })]) {
      assert.ok(!JSON.stringify(res.body).includes(KEY_A), "the key must never be returned");
    }
    assert.equal((await setup(w.teacher1.token)).status, 403);
    assert.equal((await api.put("/api/assistant/admin/setup/key", { token: w.teacher1.token, body: { apiKey: KEY_A } })).status, 403);
  });

  test("every organization uses only its own key; one without a key uses the platform's", async () => {
    assert.equal(await whichKey(w.adminA), `key:AAAA model:${(await setup(w.adminA)).body.platformModel}`);
    assert.match(await whichKey(w.adminB), /^key:BBBB /);
    assert.match(await whichKey(w.adminC), /^key:platform /);
  });

  test("the model is chosen from the list Google gives for the key", async () => {
    const models = await api.get("/api/assistant/admin/setup/models", { token: w.adminA });
    assert.equal(models.status, 200);
    assert.ok(models.body.some((m) => m.id === "gemini-3.5-flash"));
    assert.equal((await api.put("/api/assistant/admin/setup/settings", { token: w.adminA, body: { model: "not-a-model" } })).status, 400);
    assert.equal((await api.put("/api/assistant/admin/setup/settings", { token: w.adminC, body: { model: "gemini-3.5-flash" } })).status, 400); // no own key
    const set = await api.put("/api/assistant/admin/setup/settings", { token: w.adminA, body: { model: "gemini-3.5-flash" } });
    assert.equal(set.status, 200);
    assert.equal(set.body.model, "gemini-3.5-flash");
    assert.equal(await whichKey(w.adminA), "key:AAAA model:gemini-3.5-flash");
    assert.doesNotMatch(await whichKey(w.adminB), /gemini-3\.5-flash$/); // B keeps its own (default) model
  });

  test("turning the integration off stops AI for that organization only", async () => {
    assert.equal((await api.put("/api/assistant/admin/setup/settings", { token: w.adminA, body: { enabled: false } })).status, 200);
    assert.equal((await ask(w.adminA, "hello")).status, 403);
    assert.equal((await api.get("/api/assistant/status", { token: w.teacher1.token })).body.available, false);
    assert.match(await whichKey(w.adminB), /^key:BBBB/);
    assert.equal((await api.put("/api/assistant/admin/setup/settings", { token: w.adminA, body: { enabled: true } })).status, 200);
    assert.equal((await api.get("/api/assistant/status", { token: w.teacher1.token })).body.available, true);
  });

  test("an organization on the platform key has an hourly allowance; own keys are not limited by it", async () => {
    // C already asked once above.
    assert.equal((await ask(w.adminC, "two")).status, 201);
    assert.equal((await ask(w.adminC, "three")).status, 201);
    const over = await ask(w.adminC, "four");
    assert.equal(over.status, 429);
    assert.match(over.body.message, /own Gemini key/);
    for (let i = 0; i < 4; i += 1) assert.equal((await ask(w.adminB, `own key ${i}`)).status, 201);
  });

  test("removing the key falls back to the platform key", async () => {
    const removed = await api.del("/api/assistant/admin/setup/key", { token: w.adminA });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.hasKey, false);
    assert.equal(removed.body.model, "");
    assert.match(await whichKey(w.adminA), /^key:platform /);
  });
});
