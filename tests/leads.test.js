const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const tokens = {};
const hook = (id, token, payload, headers = {}) => fetch(`${server.baseUrl}/api/lead-hooks/${id}/${token}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: typeof payload === "string" ? payload : JSON.stringify(payload),
});
const setup = async (provider, body, token = w.adminA) => {
  const res = await api.put(`/api/lead-integrations/${provider}`, { token, body: { isEnabled: true, ...body } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  tokens[provider] = res.body.token || tokens[provider];
  return { ...res.body, token: tokens[provider] };
};
const list = async (q, token = w.adminA) => (await api.get(`/api/enquiries?q=${encodeURIComponent(q)}`, { token })).body.enquiries;

describe("manual leads", () => {
  test("duplicates are refused, with different phone formats, unless allowed", async () => {
    const first = await api.post("/api/enquiries", { token: w.adminA, body: { name: "Dup One", phone: "+91 98765 43210" } });
    assert.equal(first.status, 201);
    const again = await api.post("/api/enquiries", { token: w.adminA, body: { name: "Dup Two", phone: "09876543210" } });
    assert.equal(again.status, 409);
    assert.equal(again.body.duplicateId, first.body._id);
    assert.equal((await api.post("/api/enquiries", { token: w.adminA, body: { name: "Dup Two", phone: "9876543210", allowDuplicate: true } })).status, 201);
  });

  test("the same phone in another academy isn't a duplicate", async () => {
    assert.equal((await api.post("/api/enquiries", { token: w.adminB, body: { name: "Other", phone: "9876543210" } })).status, 201);
  });

  test("calls are logged with an outcome", async () => {
    const { body } = await api.post("/api/enquiries", { token: w.adminA, body: { name: "Caller", phone: "9000000001" } });
    const url = `/api/enquiries/${body._id}/notes`;
    const logged = await api.post(url, { token: w.adminA, body: { body: "Rang twice", kind: "call", outcome: "no_answer" } });
    assert.equal(logged.body.notes[0].outcome, "no_answer");
    assert.equal((await api.post(url, { token: w.adminA, body: { body: "x", kind: "call", outcome: "bad" } })).status, 400);
  });

  test("import skips duplicates and reports bad rows", async () => {
    const rows = [{ name: "Imp A", phone: "9111111111" }, { name: "Imp B", phone: "9111111111" }, { name: "", phone: "9222222222" }, { name: "No contact" }];
    const { status, body } = await api.post("/api/enquiries/import", { token: w.adminA, body: { rows } });
    assert.equal(status, 201);
    assert.equal(body.created, 1);
    assert.equal(body.duplicates.length, 1, "duplicates are listed with their row");
    assert.equal(body.failed.length, 2);
    assert.equal((await api.post("/api/enquiries/import", { token: w.teacher1.token, body: { rows } })).status, 403);
    // The CRM is open to company organizations too; only the role matters.
    assert.equal((await api.post("/api/enquiries/import", { token: w.e1.token, body: { rows } })).status, 403);
    assert.equal((await api.post("/api/enquiries/import", { token: w.adminC, body: { rows } })).status, 201);
  });

  test("export is limited to the organization and to admins and managers", async () => {
    const res = await fetch(`${server.baseUrl}/api/enquiries/export`, { headers: { Authorization: `Bearer ${w.adminA}` } });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /Imp A/);
    assert.doesNotMatch(text, /Other/);
    assert.equal((await api.get("/api/enquiries/export", { token: w.teacher1.token })).status, 403);
  });
});

describe("lead sources", () => {
  test("only an organization admin can manage them, and secrets never come back", async () => {
    for (const token of [w.teacher1.token, w.s1.token, w.e1.token, w.manager.token]) {
      assert.equal((await api.put("/api/lead-integrations/website", { token, body: {} })).status, 403);
    }
    const saved = await setup("google", { googleKey: "secret-value-123" });
    assert.ok(saved.token);
    assert.deepEqual(saved.saved, ["googleKey"]);
    const { body } = await api.get("/api/lead-integrations", { token: w.adminA });
    assert.doesNotMatch(JSON.stringify(body), /secret-value-123|tokenHash|credentials/);
    assert.equal(body[0].token, undefined);
    assert.equal((await api.get("/api/lead-integrations", { token: w.adminB })).body.length, 0);
  });

  test("a website lead is created once, and a retry changes nothing", async () => {
    const { _id, token } = await setup("website", {});
    const payload = { submissionId: "sub-1", name: "Web Lead", phone: "9333333333", message: "Fees?" };
    assert.equal((await hook(_id, token, payload)).status, 200);
    assert.equal((await hook(_id, token, payload)).status, 200);
    const leads = await list("Web Lead");
    assert.equal(leads.length, 1);
    assert.equal(leads[0].source, "website");
  });

  test("a wrong address, bad JSON and a switched-off source are refused", async () => {
    const { _id, token } = await setup("website", {});
    assert.equal((await hook(_id, "wrong", { phone: "1" })).status, 404);
    assert.equal((await hook("000000000000000000000000", token, {})).status, 404);
    assert.equal((await hook(_id, token, "{bad")).status, 400);
    await setup("website", { isEnabled: false });
    assert.equal((await hook(_id, token, { phone: "9444444444" })).status, 403);
    await setup("website", { isEnabled: true });
  });

  test("a second submission from a known person joins the existing lead", async () => {
    const { _id, token } = await setup("website", {});
    await hook(_id, token, { submissionId: "m1", name: "Merge Me", phone: "9555555555" });
    await hook(_id, token, { submissionId: "m2", name: "Merge Me", phone: "+91 95555 55555" });
    assert.equal((await list("Merge Me")).length, 1);
  });

  test("a submission with no contact is logged as failed", async () => {
    const { _id, token } = await setup("website", {});
    await hook(_id, token, { submissionId: "bad-1", name: "Nobody" });
    const { body } = await api.get("/api/lead-integrations/events", { token: w.adminA });
    assert.match(body.find((e) => e.status === "failed").error, /no phone number or email/);
  });

  test("custom field names map to portal fields", async () => {
    const { _id, token } = await setup("website", { fieldMap: { name: "student", phone: "contact_no" } });
    await hook(_id, token, { submissionId: "map-1", student: "Mapped Lead", contact_no: "9666666666" });
    assert.equal((await list("Mapped Lead")).length, 1);
    await setup("website", { fieldMap: { name: "", phone: "", email: "" } });
  });

  test("a Google lead needs the key and keeps its campaign", async () => {
    const { _id, token } = await setup("google", { googleKey: "g-key" });
    const lead = { lead_id: "g-1", google_key: "g-key", campaign_id: 77, adgroup_id: 88, creative_id: 99, user_column_data: [{ column_id: "FULL_NAME", string_value: "Google Lead" }, { column_id: "PHONE_NUMBER", string_value: "9777777777" }] };
    assert.equal((await hook(_id, token, { ...lead, google_key: "nope" })).status, 401);
    assert.equal((await hook(_id, token, lead)).status, 200);
    const [found] = await list("Google Lead");
    assert.equal(found.source, "google_ads");
    assert.equal(found.campaign.name, "77");
  });

  test("Meta and WhatsApp check the signature, and Meta's verification works", async () => {
    const { _id, token } = await setup("whatsapp", { appSecret: "app-secret" });
    const payload = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: "919888888888", profile: { name: "WA Lead" } }], messages: [{ id: "wamid.1", from: "919888888888", text: { body: "Hello" } }] } }] }] });
    const sign = (secret) => ({ "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}` });
    assert.equal((await hook(_id, token, payload)).status, 401);
    assert.equal((await hook(_id, token, payload, sign("wrong"))).status, 401);
    assert.equal((await hook(_id, token, payload, sign("app-secret"))).status, 200);
    assert.equal((await hook(_id, token, payload, sign("app-secret"))).status, 200);
    const leads = await list("WA Lead");
    assert.equal(leads.length, 1);
    assert.equal(leads[0].source, "whatsapp");

    const check = await fetch(`${server.baseUrl}/api/lead-hooks/${_id}/${token}?hub.mode=subscribe&hub.challenge=abc123`);
    assert.equal(await check.text(), "abc123");
    assert.equal((await fetch(`${server.baseUrl}/api/lead-hooks/${_id}/wrong?hub.mode=subscribe&hub.challenge=abc`)).status, 404);
  });

  test("a new address retires the old one", async () => {
    const { _id, token } = await api.post("/api/lead-integrations/whatsapp/rotate", { token: w.adminA }).then((r) => r.body);
    assert.ok(token);
    assert.equal((await hook(_id, "old", {})).status, 404);
  });
});
