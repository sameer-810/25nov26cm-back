const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");
const { STATUSES, LEGACY_STATUSES, OPEN_STATUSES, stageOf, statusesOf } = require("../utils/leadStages");

let server;
let api;
let w;
let Notification;
let Enquiry;

async function ok(promise, status = 200) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
}
const status = async (promise) => (await promise).status;
const post = (route, token, body) => api.post(route, { token, body });
const put = (route, token, body) => api.put(route, { token, body });
const get = (route, token) => api.get(route, { token });

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  Notification = require("../models/Notification");
  Enquiry = require("../models/Enquiry");
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("lead stages", () => {
  test("the 25 Baker statuses map onto cold, hot and dead, and old values still map", () => {
    assert.equal(STATUSES.length, 25);
    assert.equal(stageOf("new"), "cold");
    assert.equal(stageOf("meeting_scheduled"), "hot");
    assert.equal(stageOf("refunded"), "dead");
    assert.deepEqual(LEGACY_STATUSES.map(stageOf), ["hot", "hot", "dead"]);
    assert.ok(!OPEN_STATUSES.includes("completed") && !OPEN_STATUSES.includes("not_interested") && OPEN_STATUSES.includes("follow_up"));
    assert.equal(statusesOf("cold").length, 4);
  });
});

describe("CRM in a company organization", () => {
  let lead;

  test("an admin creates a lead for an employee, who sees only their own", async () => {
    lead = await ok(post("/api/enquiries", w.adminC, { name: "Ravi Kumar", phone: "9100000001", source: "google_ads", assignedTo: w.e1.user._id, nextFollowUpDate: "2020-01-01" }), 201);
    assert.equal(lead.status, "new");
    const other = await ok(post("/api/enquiries", w.manager.token, { name: "Other Co Lead", phone: "9100000002", assignedTo: w.e2.user._id }), 201);
    const mine = await ok(get("/api/enquiries", w.e1.token));
    assert.deepEqual(mine.enquiries.map((e) => e._id), [lead._id]);
    assert.equal(mine.enquiries[0].stage, "cold");
    assert.deepEqual(mine.stages, { cold: 1, hot: 0, dead: 0 });
    assert.equal(await status(get(`/api/enquiries/${other._id}`, w.e1.token)), 404);
    assert.equal(await status(put(`/api/enquiries/${lead._id}`, w.e1.token, { assignedTo: w.e2.user._id })), 403);
    assert.equal(await status(get("/api/enquiries/staff", w.e1.token)), 403);
    const staff = await ok(get("/api/enquiries/staff", w.adminC));
    assert.ok(staff.some((p) => p._id === w.e1.user._id));
  });

  test("every status is accepted and the stage follows it; unknown ones are refused", async () => {
    for (const s of ["answered", "payment_done", "wrong_number"]) {
      const updated = await ok(put(`/api/enquiries/${lead._id}`, w.e1.token, { status: s }));
      assert.equal(updated.stage, stageOf(s));
    }
    assert.equal(await status(put(`/api/enquiries/${lead._id}`, w.e1.token, { status: "converted_maybe" })), 400);
    await ok(put(`/api/enquiries/${lead._id}`, w.e1.token, { status: "meeting_scheduled" }));
    assert.equal((await ok(get("/api/enquiries?stage=hot", w.adminC))).total, 1);
    assert.equal((await ok(get("/api/enquiries?stage=dead", w.adminC))).total, 0);
  });

  test("the report counts by stage, status and telecaller", async () => {
    const report = await ok(get("/api/enquiries/report", w.adminC));
    assert.equal(report.total, 2);
    assert.deepEqual(report.stages, { cold: 1, hot: 1, dead: 0 });
    assert.equal(report.statuses.meeting_scheduled, 1);
    const e1Row = report.byAssignee.find((r) => r.assignedTo === w.e1.user._id);
    assert.deepEqual({ total: e1Row.total, open: e1Row.open, hot: e1Row.hot, name: e1Row.name }, { total: 1, open: 1, hot: 1, name: "Emp One" });
    assert.equal(report.dueCount, 1);
    assert.equal(await status(get("/api/enquiries/report", w.e1.token)), 403);
  });

  test("a hot lead is escalated to a ticket once", async () => {
    const { ticket } = await ok(post(`/api/enquiries/${lead._id}/escalate`, w.e1.token, {}), 201);
    assert.match(ticket.ticketKey, /^TKT-/);
    const detail = await ok(get(`/api/enquiries/${lead._id}`, w.e1.token));
    assert.equal(detail.ticketId.ticketKey, ticket.ticketKey);
    const full = await ok(get(`/api/tickets/${ticket._id}`, w.adminC));
    const t = full.ticket || full;
    assert.equal(t.subject, "Hot lead: Ravi Kumar");
    assert.match(t.description, /Phone: 9100000001/);
    assert.equal(await status(post(`/api/enquiries/${lead._id}/escalate`, w.e1.token, {})), 409);
  });

  test("due follow-ups remind the telecaller once per day", async () => {
    const { remindDueFollowUps } = require("../jobs/leadReminders");
    const before_ = await Notification.countDocuments({ userId: w.e1.user._id, title: "Follow-up due" });
    assert.ok((await remindDueFollowUps()) >= 1);
    assert.equal(await Notification.countDocuments({ userId: w.e1.user._id, title: "Follow-up due" }), before_ + 1);
    assert.equal(await remindDueFollowUps(), 0);
    // A new follow-up date reminds again when it falls due.
    await ok(put(`/api/enquiries/${lead._id}`, w.e1.token, { nextFollowUpDate: "2021-01-01" }));
    assert.equal((await Enquiry.findById(lead._id).lean()).remindedFor, "");
    assert.equal(await remindDueFollowUps(), 1);
  });

  test("switching the CRM off closes leads and lead sources for the organization", async () => {
    await ok(api.patch("/api/organizations/my/features", { token: w.adminC, body: { features: { crm: false } } }));
    assert.equal(await status(get("/api/enquiries", w.adminC)), 403);
    assert.equal(await status(get("/api/lead-integrations", w.adminC)), 403);
    await ok(api.patch("/api/organizations/my/features", { token: w.adminC, body: { features: { crm: true } } }));
    assert.equal(await status(get("/api/enquiries", w.adminC)), 200);
    assert.equal(await status(api.patch("/api/organizations/my/features", { token: w.adminC, body: { features: { enquiries: false } } })), 400);
  });
});

describe("timeline, WhatsApp and details", () => {
  let lead;
  const OUTCOMES = ["connected", "no_answer", "busy", "wrong_number", "call_back"];

  test("notes and calls with every outcome build the timeline, in the telecaller's name", async () => {
    lead = await ok(post("/api/enquiries", w.adminC, { name: "Timeline Lead", phone: "+91 91000 00003", email: "Timeline@Example.com", assignedTo: w.e1.user._id }), 201);
    assert.equal(lead.email, "timeline@example.com");
    for (const outcome of OUTCOMES) await ok(post(`/api/enquiries/${lead._id}/notes`, w.e1.token, { body: `Call ${outcome}`, kind: "call", outcome }), 201);
    const noted = await ok(post(`/api/enquiries/${lead._id}/notes`, w.e1.token, { body: "Plain note" }), 201);
    assert.deepEqual(noted.notes.map((n) => n.kind), [...OUTCOMES.map(() => "call"), "note"]);
    assert.deepEqual(noted.notes.map((n) => n.outcome), [...OUTCOMES, ""]);
    assert.equal(noted.notes[0].authorName, "Emp One");
    assert.equal(await status(post(`/api/enquiries/${lead._id}/notes`, w.e1.token, { body: "", kind: "call", outcome: "busy" })), 400);
    assert.equal(await status(post(`/api/enquiries/${lead._id}/notes`, w.e1.token, { body: "x", kind: "call" })), 400);
    assert.equal(await status(post(`/api/enquiries/${lead._id}/notes`, w.e2.token, { body: "not mine" })), 404);
  });

  test("status and assignment changes are recorded and the new telecaller is told", async () => {
    await ok(put(`/api/enquiries/${lead._id}`, w.e1.token, { status: "answered" }));
    const moved = await ok(put(`/api/enquiries/${lead._id}`, w.adminC, { assignedTo: w.e2.user._id }));
    assert.deepEqual(moved.notes.slice(-2).map((n) => [n.kind, n.body]), [["status", "new → answered"], ["assigned", "Transferred from Emp One to Emp Two"]]);
    assert.ok(await Notification.exists({ userId: w.e2.user._id, title: "Lead transferred to you" }));
    assert.equal(await status(get(`/api/enquiries/${lead._id}`, w.e1.token)), 404);
    const back = await ok(put(`/api/enquiries/${lead._id}`, w.adminC, { assignedTo: w.e1.user._id, status: "answered" }));
    assert.equal(back.notes.filter((n) => n.kind === "status").length, 1);
    assert.equal(back.notes.filter((n) => n.kind === "assigned").length, 2);
  });

  test("the admin keeps WhatsApp templates and a telecaller sends one", async () => {
    assert.equal(await status(put("/api/enquiries/templates", w.e1.token, { templates: [] })), 403);
    assert.equal(await status(put("/api/enquiries/templates", w.adminC, { templates: [{ name: "x" }] })), 400);
    assert.equal(await status(put("/api/enquiries/templates", w.adminC, { templates: Array.from({ length: 21 }, () => ({ name: "n", body: "b" })) })), 400);
    const saved = await ok(put("/api/enquiries/templates", w.adminC, { templates: [{ name: "Intro", body: "Hi {name}, {agent} from {org} here. Course: {course}" }] }));
    assert.equal(saved.length, 1);
    const mine = await ok(get("/api/enquiries/templates", w.e1.token));
    assert.equal(mine[0].name, "Intro");
    const sent = await ok(post(`/api/enquiries/${lead._id}/whatsapp`, w.e1.token, { body: mine[0].body }), 201);
    const text = `Hi Timeline Lead, Emp One from Comp C ${w.tag} here. Course:`;
    assert.equal(sent.url, `https://wa.me/919100000003?text=${encodeURIComponent(text)}`);
    const last = sent.enquiry.notes[sent.enquiry.notes.length - 1];
    assert.deepEqual([last.kind, last.body, last.authorName], ["whatsapp", text, "Emp One"]);
    const noPhone = await ok(post("/api/enquiries", w.adminC, { name: "Email Only", email: "only@example.com" }), 201);
    assert.equal(await status(post(`/api/enquiries/${noPhone._id}/whatsapp`, w.adminC, { body: "hi" })), 400);
    assert.equal(await status(post(`/api/enquiries/${lead._id}/whatsapp`, w.e1.token, { body: "" })), 400);
    assert.equal(await status(post(`/api/enquiries/${lead._id}/whatsapp`, w.e2.token, { body: "hi" })), 404);
  });

  test("details are edited under the same contact and duplicate rules", async () => {
    const other = await ok(post("/api/enquiries", w.adminC, { name: "Taken", phone: "9100000004" }), 201);
    assert.equal(await status(put(`/api/enquiries/${lead._id}`, w.e1.token, { phone: "9100000004" })), 409);
    const edited = await ok(put(`/api/enquiries/${lead._id}`, w.e1.token, { name: "Timeline Lead Jr", phone: "9100000005", email: "", source: "referral" }));
    assert.deepEqual([edited.name, edited.phone, edited.email, edited.source], ["Timeline Lead Jr", "9100000005", "", "referral"]);
    assert.equal(await status(put(`/api/enquiries/${lead._id}`, w.e1.token, { phone: "", email: "" })), 400);
    assert.equal(await status(put(`/api/enquiries/${lead._id}`, w.e1.token, { source: "tv" })), 400);
    assert.equal(await status(put(`/api/enquiries/${other._id}`, w.adminC, { name: "" })), 400);
    assert.equal(await status(put(`/api/enquiries/${other._id}`, w.adminC, { nextFollowUpDate: "soon" })), 400);
  });

  test("search, filters, pagination and the due tile agree", async () => {
    const all = await ok(get("/api/enquiries", w.adminC));
    assert.ok(all.total >= 5);
    assert.equal((await ok(get("/api/enquiries?q=Jr", w.adminC))).total, 1);
    assert.equal((await ok(get("/api/enquiries?q=9100000005", w.adminC))).total, 1);
    assert.equal((await ok(get("/api/enquiries?q=only%40example", w.adminC))).total, 1);
    assert.equal((await ok(get("/api/enquiries?source=referral", w.adminC))).total, 1);
    const answered = await ok(get("/api/enquiries?status=answered", w.adminC));
    assert.ok(answered.total >= 1 && answered.enquiries.every((e) => e.status === "answered"));
    const mine = await ok(get(`/api/enquiries?assignedTo=${w.e1.user._id}`, w.adminC));
    assert.ok(mine.total >= 1 && mine.enquiries.every((e) => e.assignedTo._id === w.e1.user._id));
    const paged = await ok(get("/api/enquiries?limit=2&page=2", w.adminC));
    assert.equal(paged.enquiries.length, 2);
    assert.equal(paged.pages, Math.ceil(all.total / 2));
    const due = await ok(get("/api/enquiries?due=true", w.adminC));
    assert.equal(due.total, all.dueCount);
    assert.ok(due.total >= 1 && due.enquiries.every((e) => e.nextFollowUpDate <= all.today));
  });

  test("all 25 statuses and the 3 older ones are accepted, each change on the timeline", async () => {
    const l = await ok(post("/api/enquiries", w.adminC, { name: "Every Status", phone: "9100000007" }), 201);
    for (const s of [...STATUSES, ...LEGACY_STATUSES]) assert.equal((await ok(put(`/api/enquiries/${l._id}`, w.adminC, { status: s }))).stage, stageOf(s));
    const detail = await ok(get(`/api/enquiries/${l._id}`, w.adminC));
    assert.equal(detail.notes.filter((n) => n.kind === "status").length, STATUSES.length + LEGACY_STATUSES.length - 1);
  });

  test("a lead source can default to an employee telecaller", async () => {
    const res = await ok(put("/api/lead-integrations/website", w.adminC, { isEnabled: true, defaultAssignee: w.e1.user._id }));
    assert.equal(res.defaultAssignee, w.e1.user._id);
    const hook = await fetch(`${server.baseUrl}/api/lead-hooks/${res._id}/${res.token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ submissionId: "co-1", name: "Site Lead", phone: "9100000008" }) });
    assert.equal(hook.status, 200);
    const [found] = (await ok(get("/api/enquiries?q=Site%20Lead", w.e1.token))).enquiries;
    assert.equal(found.assignedTo._id, w.e1.user._id);
    assert.ok(await Notification.exists({ userId: w.e1.user._id, title: "New lead assigned to you" }));
  });

  test("telecallers can't delete; a deleted lead is gone and its phone is free; outsiders see nothing", async () => {
    assert.equal(await status(api.del(`/api/enquiries/${lead._id}`, { token: w.e1.token })), 403);
    assert.equal(await status(get(`/api/enquiries/${lead._id}`, w.adminA)), 404);
    assert.equal(await status(get("/api/enquiries", w.superToken)), 403);
    assert.equal(await status(get("/api/enquiries", w.s1.token)), 403);
    const gone = await ok(post("/api/enquiries", w.adminC, { name: "Bye", phone: "9100000006" }), 201);
    await ok(api.del(`/api/enquiries/${gone._id}`, { token: w.manager.token }));
    assert.equal(await status(get(`/api/enquiries/${gone._id}`, w.adminC)), 404);
    assert.equal((await ok(get("/api/enquiries?q=Bye", w.adminC))).total, 0);
    await ok(post("/api/enquiries", w.adminC, { name: "Bye Again", phone: "9100000006" }), 201);
  });

  test("discussions, follow-up history and corrected notes stay on the profile", async () => {
    const l = await ok(post("/api/enquiries", w.adminC, { name: "Profile Lead", phone: "9100000009", assignedTo: w.e1.user._id }), 201);
    let detail = await ok(post(`/api/enquiries/${l._id}/notes`, w.e1.token, { body: "Met the parent at the office", kind: "discussion" }), 201);
    const discussion = detail.notes.find((n) => n.kind === "discussion");
    assert.equal(discussion.authorName, "Emp One");

    detail = await ok(put(`/api/enquiries/${l._id}`, w.e1.token, { nextFollowUpDate: "2026-12-01" }));
    detail = await ok(put(`/api/enquiries/${l._id}`, w.e1.token, { nextFollowUpDate: "" }));
    assert.deepEqual(detail.notes.filter((n) => n.kind === "followup").map((n) => n.body), ["Follow-up set for 2026-12-01", "Follow-up cleared"]);

    detail = await ok(put(`/api/enquiries/${l._id}/notes/${discussion._id}`, w.e1.token, { body: "Met both parents at the office" }));
    const edited = detail.notes.find((n) => n._id === discussion._id);
    assert.equal(edited.body, "Met both parents at the office");
    assert.ok(edited.editedAt);
    await ok(put(`/api/enquiries/${l._id}/notes/${discussion._id}`, w.adminC, { body: "Corrected by the admin" }));

    // Another telecaller can't edit, automatic entries never change, and the lead persists as saved.
    await ok(put(`/api/enquiries/${l._id}`, w.adminC, { assignedTo: w.e2.user._id }));
    assert.equal(await status(put(`/api/enquiries/${l._id}/notes/${discussion._id}`, w.e1.token, { body: "x" })), 404);
    const followup = detail.notes.find((n) => n.kind === "followup");
    assert.equal(await status(put(`/api/enquiries/${l._id}/notes/${followup._id}`, w.adminC, { body: "x" })), 404);
    assert.equal(await status(put(`/api/enquiries/${l._id}/notes/${discussion._id}`, w.adminC, { body: " " })), 400);
    const stored = await ok(get(`/api/enquiries/${l._id}`, w.adminC));
    assert.equal(stored.notes.find((n) => n._id === discussion._id).body, "Corrected by the admin");
    assert.equal(await status(put(`/api/enquiries/${l._id}/notes/${discussion._id}`, w.adminA, { body: "x" })), 404);
  });
});
