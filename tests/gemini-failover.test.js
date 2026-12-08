// Three Gemini keys with automatic failover: the switching rules against a mocked Google, then the
// settings API and the assistant using it.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");
const gemini = require("../utils/assistant/providers/gemini");
const { order, runFailover } = require("../utils/assistant/failover");

const keys = [1, 2, 3].map((slot) => ({ slot, apiKey: `key-number-${slot}-0123456789abcdef` }));
const realFetch = global.fetch;

// Google as a table: what each key answers. Every call is recorded.
async function ask(answers, list = keys) {
  const calls = [];
  const notes = [];
  global.fetch = async (_url, options) => {
    const slot = Number(options.headers["x-goog-api-key"].split("-")[2]);
    calls.push(slot);
    const status = answers[slot] ?? 200;
    if (status === "network") throw new TypeError("fetch failed");
    if (status === 200) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: `from ${slot}` }] } }] }), { status: 200 });
    const message = status === 400 ? "API key not valid. Please pass a valid API key." : "refused";
    return new Response(JSON.stringify({ error: { message } }), { status });
  };
  try {
    const result = await runFailover(list, (key, isLast) => gemini.chat({
      system: "s", messages: [{ role: "user", content: "q" }], model: "gemini-test", maxTokens: 10, temperature: 0, timeoutMs: 1000, apiKey: key.apiKey, retry: isLast,
    }), async (slot, failure) => notes.push([slot, failure?.message || "ok"]));
    return { result, calls, notes };
  } catch (err) {
    return { err, calls, notes };
  } finally {
    global.fetch = realFetch;
  }
}

describe("switching rules", () => {
  test("all keys valid: only Key 1 is called, once", async () => {
    const { result, calls } = await ask({});
    assert.deepEqual([result.slot, result.text, calls], [1, "from 1", [1]]);
  });
  test("primary empty: Key 2 answers", async () => {
    const { result, calls } = await ask({}, keys.slice(1));
    assert.deepEqual([result.slot, calls], [2, [2]]);
  });
  for (const [name, status] of [["invalid", 400], ["unauthorised", 401], ["out of quota", 429], ["unsupported model", 404], ["in an outage", 503], ["unreachable", "network"]]) {
    test(`primary ${name}: Key 2 answers, Key 1 tried once`, async () => {
      const { result, calls } = await ask({ 1: status });
      assert.deepEqual([result.slot, calls], [2, [1, 2]]);
    });
  }
  test("Keys 1 and 2 unavailable: Key 3 answers", async () => {
    const { result, calls } = await ask({ 1: 429, 2: 403 });
    assert.deepEqual([result.slot, calls], [3, [1, 2, 3]]);
  });
  test("all unavailable: one clear failure", async () => {
    const { err, calls, notes } = await ask({ 1: 401, 2: 429, 3: 429 });
    assert.equal(err.allKeysFailed, true);
    assert.deepEqual(calls, [1, 2, 3]);
    assert.equal(notes.length, 3);
  });
  test("a bad request is not blamed on the key and nothing else is called", async () => {
    const { err, calls } = await ask({ 1: 422 });
    assert.equal(err.status, 422);
    assert.deepEqual(calls, [1]);
  });
  test("rejected keys are skipped, cooling ones go last, and failover can be switched off", () => {
    const slots = (state, on = true) => order(keys, state, on).map((k) => k.slot);
    assert.deepEqual(slots({ 1: { rejected: true } }), [2, 3]);
    assert.deepEqual(slots({ 1: { coolUntil: new Date(Date.now() + 60000) } }), [2, 3, 1]);
    assert.deepEqual(slots({ 1: { coolUntil: new Date(Date.now() - 60000) } }), [1, 2, 3]);
    assert.deepEqual(slots({}, false), [1]);
  });
});

describe("settings and the assistant", () => {
  let server;
  let api;
  let w;
  let Organization;
  const KEY = (name) => `AIzaTest-${name}-0123456789abcdef`;
  const ok = async (promise, status = 200) => {
    const res = await promise;
    assert.equal(res.status, status, JSON.stringify(res.body));
    return res.body;
  };
  const save = (slot, apiKey, token = w.adminA) => api.put("/api/assistant/admin/setup/key", { token, body: { slot, apiKey } });
  const setup = () => ok(api.get("/api/assistant/admin/setup", { token: w.adminA }));
  const question = () => ok(api.post("/api/assistant/messages", { token: w.teacher1.token, body: { message: "[[whichkey]]" } }), 201);
  const remove = (slot) => ok(api.del(`/api/assistant/admin/setup/key?slot=${slot}`, { token: w.adminA }));

  before(async () => {
    server = await startServer({ AI_PROVIDER: "fake", ASSISTANT_RATE_LIMIT: "100" });
    api = makeClient(server.baseUrl);
    w = await buildWorld(api);
    await mongoose.connect(server.uri);
    Organization = require("../models/Organization");
  });
  after(async () => {
    await mongoose.disconnect();
    if (server) await server.stop();
  });

  test("three keys are saved encrypted, masked, and only the admin can change them", async () => {
    await ok(save(1, KEY("aaaa1111")));
    await ok(save(2, KEY("bbbb2222")));
    const last = await ok(save(3, KEY("cccc3333")));
    assert.deepEqual(last.keys.map((k) => [k.slot, k.saved, k.active, k.status]), [[1, true, true, "ready"], [2, true, false, "ready"], [3, true, false, "ready"]]);
    assert.ok(!JSON.stringify(last).includes("AIzaTest-"));
    const stored = await Organization.findById(w.A.organization._id).select("+assistant.apiKey +assistant.apiKey2 +assistant.apiKey3").lean();
    for (const field of ["apiKey", "apiKey2", "apiKey3"]) assert.ok(stored.assistant[field] && !stored.assistant[field].includes("AIzaTest"));
    assert.equal((await save(2, KEY("aaaa1111"))).status, 400, "a backup must differ");
    assert.equal((await save(4, KEY("dddd4444"))).status, 400);
    assert.equal((await save(1, KEY("eeee5555"), w.teacher1.token)).status, 403);
  });

  test("a failing Key 1 hands over to Key 2, and the settings show why", async () => {
    assert.match((await question()).message.content, /key:cdef/);
    await ok(save(1, KEY("noquota-one")));
    await question();
    const state = await setup();
    assert.deepEqual(state.keys.map((k) => k.status), ["cooling", "ready", "ready"]);
    assert.match(state.keys[0].lastError, /Quota/);
    assert.ok(state.keys[1].lastUsedAt && state.keys[1].active);
  });

  test("a revoked key is skipped until it is replaced", async () => {
    await ok(save(1, KEY("revoked-one")));
    await question();
    assert.equal((await setup()).keys[0].status, "rejected");
    const used = (await setup()).keys[0].lastErrorAt;
    await question();
    assert.equal((await setup()).keys[0].lastErrorAt, used, "not tried again");
    await ok(save(1, KEY("fixed-one")));
    assert.equal((await setup()).keys[0].status, "ready");
  });

  test("the third key answers; with none left the user gets a clear message", async () => {
    await ok(save(1, KEY("outage-one")));
    await ok(save(2, KEY("nomodel-two")));
    assert.equal((await question()).message.failed, false);
    assert.ok((await setup()).keys[2].lastUsedAt);
    await ok(save(3, KEY("noquota-three")));
    const failed = await question();
    assert.equal(failed.message.failed, true);
    assert.match(failed.message.content, /None of your organization's Gemini keys/);
  });

  test("failover off uses only the first key; an empty Key 1 uses Key 2", async () => {
    await ok(save(2, KEY("good-two")));
    await ok(save(1, KEY("noquota-again")));
    await ok(api.put("/api/assistant/admin/setup/settings", { token: w.adminA, body: { failover: false } }));
    assert.equal((await question()).message.failed, true);
    await ok(api.put("/api/assistant/admin/setup/settings", { token: w.adminA, body: { failover: true } }));
    await remove(1);
    const state = await setup();
    assert.deepEqual(state.keys.map((k) => k.saved), [false, true, true]);
    assert.equal(state.keys[1].active, true);
    assert.equal((await question()).message.failed, false);
  });

  test("each key can be tested, and a key saved before there were three still works", async () => {
    assert.match((await ok(api.post("/api/assistant/admin/setup/test", { token: w.adminA, body: { slot: 2 } }))).message, /Key 2 works/);
    assert.equal((await api.post("/api/assistant/admin/setup/test", { token: w.adminA, body: { slot: 1 } })).status, 400);
    await remove(2);
    await remove(3);
    await ok(save(1, KEY("legacy-old")));
    await Organization.updateOne({ _id: w.A.organization._id }, { $unset: { "assistant.keyState": 1 } });
    const state = await setup();
    assert.deepEqual([state.keys[0].saved, state.keys[0].hint, state.keys[0].lastTest.ok], [true, "cdef", true]);
    assert.equal((await question()).message.failed, false);
  });
});
