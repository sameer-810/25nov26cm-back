// Two organizations, NFSkills Academy and Akbar's Academy, each with its own CRM and tickets.
// Nothing of one may reach the other: lists, direct ids, search, exports, reports, attachments,
// notifications, lead sources, templates, settings, or the superadmin's own account.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { startServer, makeClient, login, createOrg, createUser, hasCloudinary } = require("./helpers");

let server;
let api;
let superToken;
let tag;
let nf;
let ak;
let Notification;

async function ok(promise, status = 200) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
}
const status = async (promise) => (await promise).status;
const get = (route, token) => api.get(route, { token });
const post = (route, token, body) => api.post(route, { token, body });
const put = (route, token, body) => api.put(route, { token, body });

// One organization with an admin, a counsellor (manager) and a telecaller (teacher) who has both tools.
async function makeOrg(name, key) {
  const org = await createOrg(api, superToken, { name: `${name} ${tag}`, type: "academy", adminUsername: `${key}adm${tag}` });
  const admin = (await login(api, `${key}adm${tag}`, org.adminPassword)).token;
  const counsellor = await createUser(api, admin, { username: `${key}cn${tag}`, firstName: `${name}`, lastName: "Counsellor", role: "manager" });
  const telecaller = await createUser(api, admin, { username: `${key}tc${tag}`, firstName: `${name}`, lastName: "Telecaller", role: "teacher" });
  const lead = await ok(post("/api/enquiries", admin, { name: `${name} Lead`, phone: key === "nf" ? "9800000001" : "9800000002", assignedTo: telecaller.user._id }), 201);
  const ticket = await ok(post("/api/tickets", counsellor.token, { subject: `${name} printer`, description: `${name} office printer is jammed` }), 201);
  return { id: org.organization._id, name: `${name} ${tag}`, admin, counsellor, telecaller, lead, ticket };
}

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  superToken = (await login(api, require("./helpers").SUPERADMIN.username, require("./helpers").SUPERADMIN.password)).token;
  tag = crypto.randomBytes(3).toString("hex");
  nf = await makeOrg("NFSkills Academy", "nf");
  ak = await makeOrg("Akbars Academy", "ak");
  await mongoose.connect(server.uri);
  Notification = require("../models/Notification");
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("CRM isolation", () => {
  test("each organization lists, searches and reports only its own leads", async () => {
    for (const [mine, other] of [[nf, ak], [ak, nf]]) {
      for (const token of [mine.admin, mine.counsellor.token, mine.telecaller.token]) {
        const list = await ok(get("/api/enquiries", token));
        assert.deepEqual(list.enquiries.map((e) => e._id), [mine.lead._id]);
        assert.equal((await ok(get(`/api/enquiries?q=${encodeURIComponent(other.lead.name)}`, token))).total, 0);
        assert.equal((await ok(get(`/api/enquiries?q=${other.lead.phone}`, token))).total, 0);
      }
      const report = await ok(get("/api/enquiries/report", mine.admin));
      assert.equal(report.total, 1);
      assert.ok(report.byAssignee.every((row) => row.assignedTo === mine.telecaller.user._id));
      const staff = await ok(get("/api/enquiries/staff", mine.admin));
      assert.ok(!staff.some((p) => p._id === other.telecaller.user._id));
    }
  });

  test("another organization's lead can't be opened, edited, noted, messaged, escalated or deleted by id", async () => {
    for (const [mine, other] of [[nf, ak], [ak, nf]]) {
      const id = other.lead._id;
      assert.equal(await status(get(`/api/enquiries/${id}`, mine.admin)), 404);
      assert.equal(await status(put(`/api/enquiries/${id}`, mine.admin, { status: "answered" })), 404);
      assert.equal(await status(post(`/api/enquiries/${id}/notes`, mine.admin, { body: "peek" })), 404);
      assert.equal(await status(post(`/api/enquiries/${id}/whatsapp`, mine.admin, { body: "hi" })), 404);
      assert.equal(await status(post(`/api/enquiries/${id}/escalate`, mine.admin, {})), 404);
      assert.equal(await status(api.del(`/api/enquiries/${id}`, { token: mine.admin })), 404);
      // Assigning to the other organization's people is refused, and filtering by them finds nothing.
      assert.equal(await status(put(`/api/enquiries/${mine.lead._id}`, mine.admin, { assignedTo: other.telecaller.user._id })), 400);
      assert.equal((await ok(get(`/api/enquiries?assignedTo=${other.telecaller.user._id}`, mine.admin))).total, 0);
    }
  });

  test("the same phone number may exist in both organizations: duplicates are per organization", async () => {
    await ok(post("/api/enquiries", nf.admin, { name: "Shared Phone", phone: "9800000099" }), 201);
    await ok(post("/api/enquiries", ak.admin, { name: "Shared Phone", phone: "9800000099" }), 201);
    assert.equal(await status(post("/api/enquiries", ak.admin, { name: "Shared Phone Again", phone: "9800000099" })), 409);
  });

  test("exports hold only the organization's leads", async () => {
    for (const [mine, other] of [[nf, ak], [ak, nf]]) {
      const res = await fetch(`${server.baseUrl}/api/enquiries/export`, { headers: { Authorization: `Bearer ${mine.admin}` } });
      const text = await res.text();
      assert.match(text, new RegExp(mine.lead.name));
      assert.doesNotMatch(text, new RegExp(other.lead.name));
    }
  });

  test("WhatsApp templates and lead sources are per organization, and a webhook only feeds its own organization", async () => {
    await ok(put("/api/enquiries/templates", nf.admin, { templates: [{ name: "NF intro", body: "Hello from NFSkills" }] }));
    assert.deepEqual(await ok(get("/api/enquiries/templates", ak.telecaller.token)), []);
    assert.equal((await ok(get("/api/enquiries/templates", nf.telecaller.token)))[0].name, "NF intro");

    const source = await ok(put("/api/lead-integrations/website", ak.admin, { isEnabled: true, defaultAssignee: ak.telecaller.user._id }));
    assert.equal((await ok(get("/api/lead-integrations", nf.admin))).length, 0);
    const hook = await fetch(`${server.baseUrl}/api/lead-hooks/${source._id}/${source.token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ submissionId: "iso-1", name: "Webhook Lead", phone: "9800000003" }) });
    assert.equal(hook.status, 200);
    assert.equal((await ok(get("/api/enquiries?q=Webhook", ak.admin))).total, 1);
    assert.equal((await ok(get("/api/enquiries?q=Webhook", nf.admin))).total, 0);
    assert.equal((await ok(get("/api/lead-integrations/events", nf.admin))).length, 0);
    // A lead source may not default to someone from another organization.
    assert.equal(await status(put("/api/lead-integrations/website", nf.admin, { defaultAssignee: ak.telecaller.user._id })), 400);
  });

  test("follow-up reminders go to the right organization's telecaller only", async () => {
    const { remindDueFollowUps } = require("../jobs/leadReminders");
    await ok(put(`/api/enquiries/${nf.lead._id}`, nf.admin, { nextFollowUpDate: "2020-01-01" }));
    await remindDueFollowUps();
    assert.ok(await Notification.exists({ userId: nf.telecaller.user._id, title: "Follow-up due" }));
    assert.equal(await Notification.countDocuments({ userId: ak.telecaller.user._id, title: "Follow-up due" }), 0);
    assert.equal(await Notification.countDocuments({ organizationId: ak.id, title: "Follow-up due" }), 0);
  });
});

describe("ticket isolation", () => {
  test("each organization lists, searches, reports and exports only its own tickets", async () => {
    for (const [mine, other] of [[nf, ak], [ak, nf]]) {
      const list = await ok(get("/api/tickets", mine.admin));
      assert.deepEqual(list.tickets.map((t) => t._id), [mine.ticket._id]);
      assert.equal((await ok(get("/api/tickets?q=printer", mine.admin))).total, 1);
      assert.equal((await ok(get(`/api/tickets?q=${other.name.split(" ")[0]}`, mine.admin))).total, 0);
      // Ticket numbers are per organization, so both have TKT-000001: a key search only ever finds my own.
      const byKey = await ok(get(`/api/tickets?q=${other.ticket.ticketKey}`, mine.admin));
      assert.ok(byKey.tickets.every((t) => t.organizationId === mine.id && t._id !== other.ticket._id));
      assert.equal((await ok(get("/api/tickets/reports/summary", mine.admin))).total, 1);
      const csv = await fetch(`${server.baseUrl}/api/tickets/reports/export`, { headers: { Authorization: `Bearer ${mine.admin}` } });
      const text = await csv.text();
      assert.match(text, new RegExp(mine.ticket.subject));
      assert.doesNotMatch(text, new RegExp(other.ticket.subject));
    }
  });

  test("another organization's ticket can't be read, replied to, assigned, tasked, watched or closed by id", async () => {
    for (const [mine, other] of [[nf, ak], [ak, nf]]) {
      const id = other.ticket._id;
      for (const token of [mine.admin, mine.counsellor.token, mine.telecaller.token]) {
        assert.equal(await status(get(`/api/tickets/${id}`, token)), 404);
        assert.equal(await status(post(`/api/tickets/${id}/replies`, token, { body: "peek" })), 404);
      }
      assert.equal(await status(post(`/api/tickets/${id}/assign`, mine.admin, { agentId: mine.counsellor.user._id })), 404);
      assert.equal(await status(post(`/api/tickets/${id}/status`, mine.admin, { status: "closed" })), 404);
      assert.equal(await status(post(`/api/tickets/${id}/tasks`, mine.admin, { title: "peek" })), 404);
      assert.equal(await status(post(`/api/tickets/${id}/watchers`, mine.admin, {})), 404);
      // People and categories of the other organization can't be attached to my ticket.
      assert.equal(await status(post(`/api/tickets/${mine.ticket._id}/assign`, mine.admin, { agentId: other.counsellor.user._id })), 400);
    }
  });

  test("ticket settings, agents and saved views are per organization", async () => {
    const category = await ok(post("/api/tickets/settings/categories", nf.admin, { name: `NF Hardware ${tag}` }), 201);
    const nfMeta = await ok(get("/api/tickets/meta", nf.admin));
    const akMeta = await ok(get("/api/tickets/meta", ak.admin));
    assert.ok(nfMeta.categories.some((c) => c._id === category._id));
    assert.ok(!akMeta.categories.some((c) => c._id === category._id));
    assert.ok(!akMeta.agents.some((a) => a._id === nf.counsellor.user._id));
    assert.equal(await status(post("/api/tickets", ak.counsellor.token, { subject: "x", description: "y", categoryId: category._id })), 400);
    await ok(post("/api/tickets/views", nf.admin, { name: `NF view ${tag}`, filters: { q: "printer" } }), 201);
    assert.ok(!(await ok(get("/api/tickets/views", ak.admin))).some((v) => v.name === `NF view ${tag}`));
  });

  test("attachments stay inside the organization", { skip: !hasCloudinary() }, async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.append("body", "nf file");
    form.append("files", new Blob([png], { type: "image/png" }), "nf.png");
    const event = await ok(api.post(`/api/tickets/${nf.ticket._id}/replies`, { token: nf.admin, form }), 201);
    const fileId = event.attachments[0]._id;
    assert.equal(await status(get(`/api/tickets/${nf.ticket._id}/attachments/${fileId}`, nf.admin)), 200);
    assert.equal(await status(get(`/api/tickets/${nf.ticket._id}/attachments/${fileId}`, ak.admin)), 404);
    assert.equal(await status(get(`/api/tickets/${ak.ticket._id}/attachments/${fileId}`, ak.admin)), 404);
  });

  test("ticket notifications never cross organizations", async () => {
    await ok(post(`/api/tickets/${nf.ticket._id}/replies`, nf.admin, { body: "On it" }), 201);
    assert.equal(await Notification.countDocuments({ organizationId: ak.id, relatedId: nf.ticket._id }), 0);
    assert.equal(await Notification.countDocuments({ userId: { $in: [ak.admin, ak.counsellor.user._id, ak.telecaller.user._id].filter(mongoose.isValidObjectId) }, relatedId: nf.ticket._id }), 0);
  });
});

describe("CRM to ticket workflow in each organization", () => {
  test("a telecaller raises a ticket from a lead, the counsellor works it, and the lead shows the result", async () => {
    for (const org of [nf, ak]) {
      const { ticket } = await ok(post(`/api/enquiries/${org.lead._id}/escalate`, org.telecaller.token, {}), 201);
      // The counsellor sees it once the admin hands it to them; before that it's the telecaller's own ticket.
      assert.equal(await status(get(`/api/tickets/${ticket._id}`, org.counsellor.token)), 404);
      await ok(post(`/api/tickets/${ticket._id}/assign`, org.admin, { agentId: org.counsellor.user._id }));
      const seen = await ok(get(`/api/tickets/${ticket._id}`, org.counsellor.token));
      assert.equal((seen.ticket || seen).organizationId, org.id);
      await ok(post(`/api/tickets/${ticket._id}/replies`, org.counsellor.token, { body: "Called the lead, meeting fixed" }), 201);
      await ok(post(`/api/tickets/${ticket._id}/status`, org.counsellor.token, { status: "resolved" }));
      const lead = await ok(get(`/api/enquiries/${org.lead._id}`, org.telecaller.token));
      assert.equal(lead.ticketId.ticketKey, ticket.ticketKey);
      assert.equal(lead.ticketId.status, "resolved");
    }
    // Neither organization sees the other's escalated ticket.
    assert.equal((await ok(get("/api/tickets?q=Hot%20lead", nf.admin))).total, 1);
    assert.equal((await ok(get("/api/tickets?q=Hot%20lead", ak.admin))).total, 1);
  });
});

describe("platform administration", () => {
  test("the superadmin manages organizations and features but has no CRM or ticket access", async () => {
    for (const route of ["/api/enquiries", "/api/enquiries/report", "/api/enquiries/templates", "/api/lead-integrations", "/api/tickets", "/api/tickets/meta", "/api/tickets/reports/summary", "/api/tickets/settings/config", `/api/tickets/${nf.ticket._id}`, `/api/enquiries/${nf.lead._id}`]) {
      assert.equal(await status(get(route, superToken)), 403, route);
    }
    // Per-user permissions are set from the Organizations page, so the superadmin must name an organization.
    assert.equal(await status(get("/api/tool-access", superToken)), 400);
    const orgs = await ok(get("/api/organizations", superToken));
    assert.ok(orgs.some((o) => o._id === nf.id) && orgs.some((o) => o._id === ak.id));
  });

  test("turning a feature off for one organization leaves the other untouched", async () => {
    await ok(put(`/api/organizations/${ak.id}`, superToken, { features: { crm: false, tickets: false } }));
    assert.equal(await status(get("/api/enquiries", ak.admin)), 403);
    assert.equal(await status(get("/api/tickets", ak.admin)), 200, "Tickets are compulsory and have no switch");
    assert.equal(await status(get("/api/enquiries", nf.admin)), 200);
    assert.equal(await status(get("/api/tickets", nf.admin)), 200);
    await ok(put(`/api/organizations/${ak.id}`, superToken, { features: { crm: true, tickets: true } }));
    assert.equal(await status(get("/api/enquiries", ak.admin)), 200);
    assert.equal(await status(get("/api/tickets", ak.admin)), 200);
  });

  test("tool access granted in one organization doesn't reach another", async () => {
    const nfList = await ok(get("/api/tool-access", nf.admin));
    assert.ok(nfList.every((m) => m._id !== ak.telecaller.user._id));
    assert.equal(await status(put("/api/tool-access", nf.admin, { updates: [{ userId: ak.telecaller.user._id, crm: false }] })), 400);
    const akLeads = await ok(get("/api/enquiries", ak.telecaller.token));
    assert.ok(akLeads.total >= 1 && akLeads.enquiries.every((e) => e.organizationId === ak.id));
  });

  test("the audit finds every record owned, with nothing to migrate or flag", async () => {
    const { auditTenantOwnership } = require("../scripts/audit-tenant-ownership");
    const result = await auditTenantOwnership({ apply: false });
    assert.equal(result.fixable.length, 0, JSON.stringify(result.fixable));
    assert.equal(result.flagged.length, 0, JSON.stringify(result.flagged));
    assert.ok(result.checked.Ticket >= 4 && result.checked.Enquiry >= 5 && result.checked.TicketEvent >= 4, JSON.stringify(result.checked));
  });
});
