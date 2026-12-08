// The Gemini key check names the real reason a key fails, using Google's error replies (no network).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const gemini = require("../utils/assistant/providers/gemini");

const reply = (status, error) => async () => new Response(JSON.stringify(error ? { error } : {}), { status });
async function check(fake) {
  const real = global.fetch;
  global.fetch = fake;
  try {
    return await gemini.verifyKey("AIzaSyTESTKEY0000000000000", 1000);
  } finally {
    global.fetch = real;
  }
}

test("each refusal is explained by its cause", async () => {
  assert.deepEqual(await check(reply(200)), { ok: true });
  assert.match((await check(reply(400, { message: "API key not valid. Please pass a valid API key.", details: [{ reason: "API_KEY_INVALID" }] }))).message, /not valid/);
  assert.match((await check(reply(400, { message: "API key expired. Please renew the API key.", details: [{ reason: "API_KEY_INVALID" }] }))).message, /expired/);
  assert.match((await check(reply(403, { message: "Generative Language API has not been used in project 1 before or it is disabled.", details: [{ reason: "SERVICE_DISABLED" }] }))).message, /switched off/);
  assert.match((await check(reply(429, { message: "Quota exceeded" }))).message, /quota/);
  assert.match((await check(reply(403, { message: "Requests from this referer are blocked." }))).message, /restrict/);
  assert.match((await check(reply(503, { message: "overloaded" }))).message, /trouble/);
});
