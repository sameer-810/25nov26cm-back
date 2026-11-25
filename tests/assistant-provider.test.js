const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const gemini = require("../utils/assistant/providers/gemini");

const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

function stub(status, body) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: status === 200, status, json: async () => body };
  };
  return calls;
}

const options = { system: "Rules", messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }, { role: "user", content: "Help" }], model: "test-model", maxTokens: 100, temperature: 0.2, timeoutMs: 1000 };

test("chat sends the key in a header, never the URL, and maps roles", async () => {
  process.env.AI_API_KEY = "secret-key";
  const calls = stub(200, { candidates: [{ content: { parts: [{ text: "Answer" }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } });
  const result = await gemini.chat(options);
  assert.deepEqual(result, { text: "Answer", inputTokens: 7, outputTokens: 3 });
  assert.ok(calls[0].url.endsWith("/models/test-model:generateContent"));
  assert.ok(!calls[0].url.includes("secret-key"));
  assert.equal(calls[0].init.headers["x-goog-api-key"], "secret-key");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.systemInstruction.parts[0].text, "Rules");
  assert.deepEqual(body.contents.map((c) => c.role), ["user", "model", "user"]);
});

test("provider errors never carry the key or the response body", async () => {
  process.env.AI_API_KEY = "secret-key";
  stub(403, { error: { message: "key secret-key is bad" } });
  await assert.rejects(gemini.chat(options), (err) => !err.message.includes("secret-key") && /403/.test(err.message));
});

test("errors carry Google's status for the user message and a masked detail for the log", async () => {
  stub(400, { error: { status: "INVALID_ARGUMENT", message: "API key not valid. secret-key" } });
  await assert.rejects(gemini.chat({ ...options, apiKey: "secret-key" }), (err) =>
    err.status === 400 && err.reason === "INVALID_ARGUMENT" && /API key not valid/.test(err.detail) && !err.detail.includes("secret-key"));
});

test("a server error is retried once, a client error is not", async () => {
  let calls = 0;
  global.fetch = async () => ({ ok: ++calls > 1, status: calls > 1 ? 200 : 503, json: async () => ({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }) });
  assert.equal((await gemini.chat(options)).text, "ok");
  assert.equal(calls, 2);
  const tries = stub(429, { error: { status: "RESOURCE_EXHAUSTED" } });
  await assert.rejects(gemini.chat(options), (err) => err.status === 429);
  assert.equal(tries.length, 1);
});

test("Gemini 3 models ask for JSON with low thinking", async () => {
  const calls = stub(200, { candidates: [{ content: { parts: [{ text: "{}" }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, thoughtsTokenCount: 3 } });
  const result = await gemini.chat({ ...options, model: "gemini-3.5-flash-lite" });
  const config = JSON.parse(calls[0].init.body).generationConfig;
  assert.equal(config.responseMimeType, "application/json");
  assert.deepEqual(config.thinkingConfig, { thinkingLevel: "low" });
  assert.equal(result.outputTokens, 5);
});

test("empty replies are errors", async () => {
  stub(200, { candidates: [] });
  await assert.rejects(gemini.chat(options), /no text/);
});

test("embeddings return the vector", async () => {
  const calls = stub(200, { embedding: { values: [0.1, 0.2] } });
  assert.deepEqual(await gemini.embed("text", { model: "embed-model", timeoutMs: 1000 }), [0.1, 0.2]);
  assert.ok(calls[0].url.endsWith("/models/embed-model:embedContent"));
});
