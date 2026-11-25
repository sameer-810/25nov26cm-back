const crypto = require("node:crypto");
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  // Meta's Graph API is pointed at a closed port, so a lookup always fails, without calling Meta.
  server = await startServer({ META_GRAPH_URL: "http://127.0.0.1:9" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const leadsNamed = async (prefix) => (await ok(api.get(`/api/enquiries?q=${encodeURIComponent(prefix)}&limit=100`, { token: w.adminC }))).enquiries;

describe("lead import", () => {
  const rows = [
    { name: "Imp Asha", phone: "9811100001", email: "asha@example.test", source: "Walk in", assignedTo: "" },
    { name: "Imp Bina", phone: "9811100002", course: "", nextFollowUpDate: "2026-12-01", note: "Wants evening batch" },
    { name: "Imp Asha again", phone: "+91 98111 00001" },
    { name: "", phone: "9811100003" },
    { name: "Imp Bad Email", email: "not-an-email" },
    { name: "Imp Bad Source", phone: "9811100004", source: "carrier pigeon" },
    { name: "Imp Bad Date", phone: "9811100005", nextFollowUpDate: "tomorrow" },
  ];

  test("the preview reports every row and saves nothing", async () => {
    const report = await ok(api.post("/api/enquiries/import", { token: w.adminC, body: { rows, dryRun: true } }));
    assert.equal(report.valid, 2);
    assert.equal(report.created, 0);
    assert.deepEqual(report.duplicates.map((d) => [d.row, d.matches]), [[4, "row 2 of this file"]]);
    assert.deepEqual(report.failed.map((f) => f.row), [5, 6, 7, 8]);
    assert.match(report.failed.find((f) => f.row === 7).message, /Unknown source/);
    assert.equal((await leadsNamed("Imp ")).length, 0);
  });

  test("the import creates the valid rows with their source, label and follow-up", async () => {
    const report = await ok(api.post("/api/enquiries/import", { token: w.adminC, body: { rows, label: "October fair.xlsx" } }), 201);
    assert.equal(report.created, 2);
    const leads = await leadsNamed("Imp ");
    const asha = leads.find((l) => l.name === "Imp Asha");
    assert.equal(asha.source, "walk_in");
    assert.equal(asha.campaign.name, "October fair.xlsx");
    assert.equal(leads.find((l) => l.name === "Imp Bina").nextFollowUpDate, "2026-12-01");
    // Running the same file again finds everything already there.
    const again = await ok(api.post("/api/enquiries/import", { token: w.adminC, body: { rows: rows.slice(0, 2) } }), 201);
    assert.equal(again.created, 0);
    assert.equal(again.duplicates.length, 2);
  });

  test("an assignee in the file must be a CRM person of the organization", async () => {
    const report = await ok(api.post("/api/enquiries/import", { token: w.adminC, body: { rows: [
      { name: "Imp Given", phone: "9811100010", assignedTo: w.e1.user.username },
      { name: "Imp Stranger", phone: "9811100011", assignedTo: w.teacher1.user.username },
    ] } }), 201);
    assert.equal(report.created, 1);
    assert.match(report.failed[0].message, /Nobody in the CRM/);
    assert.equal((await leadsNamed("Imp Given"))[0].assignedTo._id, w.e1.user._id);
  });
});

describe("round-robin assignment", () => {
  test("only the admin manages it, and only with CRM people of the organization", async () => {
    assert.equal((await api.put("/api/lead-rotation", { token: w.manager.token, body: { enabled: true } })).status, 403);
    assert.equal((await api.put("/api/lead-rotation", { token: w.adminC, body: { members: [w.teacher1.user._id] } })).status, 400);
  });

  test("new leads with nobody chosen go round the members in order, also when they arrive together", async () => {
    const set = await ok(api.put("/api/lead-rotation", { token: w.adminC, body: { enabled: true, members: [w.e1.user._id, w.e2.user._id] } }));
    assert.equal(set.enabled, true);
    assert.deepEqual(set.members.map((m) => m.canTakeLeads), [true, true]);
    const made = await Promise.all([1, 2, 3, 4].map((n) => ok(api.post("/api/enquiries", { token: w.adminC, body: { name: `RR Lead ${n}`, phone: `98222000${n}0` } }), 201)));
    const counts = made.reduce((all, l) => ({ ...all, [l.assignedTo]: (all[l.assignedTo] || 0) + 1 }), {});
    assert.equal(counts[w.e1.user._id], 2);
    assert.equal(counts[w.e2.user._id], 2);
    // A lead given to someone stays with them.
    const chosen = await ok(api.post("/api/enquiries", { token: w.adminC, body: { name: "RR Chosen", phone: "9822200099", assignedTo: w.manager.user._id } }), 201);
    assert.equal(String(chosen.assignedTo), w.manager.user._id);
  });

  test("imported leads follow the rotation, and someone without CRM access is skipped", async () => {
    await ok(api.put("/api/tool-access", { token: w.adminC, body: { updates: [{ userId: w.e2.user._id, crm: false }] } }));
    const report = await ok(api.post("/api/enquiries/import", { token: w.adminC, body: { rows: [{ name: "RR Imp 1", phone: "9833300001" }, { name: "RR Imp 2", phone: "9833300002" }] } }), 201);
    assert.equal(report.assigned, 2);
    const owners = (await leadsNamed("RR Imp")).map((l) => l.assignedTo._id);
    assert.deepEqual(owners, [w.e1.user._id, w.e1.user._id]);
    await ok(api.put("/api/tool-access", { token: w.adminC, body: { updates: [{ userId: w.e2.user._id, crm: true }] } }));
  });

  test("switched off, new leads stay unassigned", async () => {
    await ok(api.put("/api/lead-rotation", { token: w.adminC, body: { enabled: false } }));
    const lead = await ok(api.post("/api/enquiries", { token: w.adminC, body: { name: "RR Off", phone: "9844400001" } }), 201);
    assert.equal(lead.assignedTo, undefined);
  });
});

describe("Meta deliveries", () => {
  let hookUrl;
  let integrationId;
  const send = (payload, secret = "meta-secret") => {
    const raw = JSON.stringify(payload);
    return fetch(hookUrl, { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}` }, body: raw });
  };

  before(async () => {
    const res = await ok(api.put("/api/lead-integrations/meta", { token: w.adminC, body: { isEnabled: true, appSecret: "meta-secret", accessToken: "token", verifyToken: "my-verify" } }));
    integrationId = res._id;
    hookUrl = `${server.baseUrl}/api/lead-hooks/${res._id}/${res.token}`;
  });

  test("the subscription check needs the verify token the admin saved", async () => {
    assert.equal((await fetch(`${hookUrl}?hub.mode=subscribe&hub.challenge=c1&hub.verify_token=wrong`)).status, 403);
    const good = await fetch(`${hookUrl}?hub.mode=subscribe&hub.challenge=c2&hub.verify_token=my-verify`);
    assert.equal(await good.text(), "c2");
  });

  test("a lead Meta can't give us is recorded and Meta is told to retry", async () => {
    const res = await send({ entry: [{ changes: [{ field: "leadgen", value: { leadgen_id: "lead-777" } }] }] });
    assert.equal(res.status, 502);
    const events = await ok(api.get("/api/lead-integrations/events", { token: w.adminC }));
    const failed = events.find((e) => e.externalId === "lead-777");
    assert.equal(failed.status, "failed");
    assert.ok(failed.error);
    const status = (await ok(api.get("/api/lead-integrations", { token: w.adminC }))).find((i) => i._id === integrationId);
    assert.ok(status.lastError, "the connection shows the error");
    assert.ok(status.saved.includes("verifyToken"));

    // Meta's retry, and the admin's, are taken up again rather than dropped as duplicates.
    assert.equal((await send({ entry: [{ changes: [{ field: "leadgen", value: { leadgen_id: "lead-777" } }] }] })).status, 502);
    assert.equal((await api.post(`/api/lead-integrations/events/${failed._id}/retry`, { token: w.adminC })).status, 502);
    assert.equal((await ok(api.get("/api/lead-integrations/events", { token: w.adminC }))).filter((e) => e.externalId === "lead-777").length, 1, "one record, not one per try");
  });

  test("a bad signature is still refused before anything is recorded", async () => {
    assert.equal((await send({ entry: [] }, "wrong-secret")).status, 401);
  });
});
