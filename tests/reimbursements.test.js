// Reimbursement requests: raising, approvers, the one final decision, notifications, audit, lists and reports.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");
const { can, applyChoices } = require("../utils/permissions");

let server;
let api;
let w;
let member; // company C: a Member account allowed to decide requests
let teacher; // academy A: a teacher allowed to raise requests
let Reimbursement;
let ReimbursementAudit;
let Notification;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const grant = (token, person, permissions) => ok(api.put(`/api/tool-access/permissions/${person.user._id}`, { token, body: { permissions } }));
const pdf = () => new Blob([Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n")], { type: "application/pdf" });

function requestForm(fields = {}, files = []) {
  const values = { title: "Client visit", category: "Travel", amount: "250", expenseDate: "2026-11-20", description: "Taxi to the client", ...fields };
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) if (value !== undefined) form.append(key, typeof value === "string" ? value : JSON.stringify(value));
  for (const [blob, name] of files) form.append("attachments", blob, name);
  return form;
}
const raise = (token, fields, files) => api.post("/api/reimbursements", { token, form: requestForm(fields, files) });
const list = (token, query = "") => ok(api.get(`/api/reimbursements${query}`, { token }));
const pay = (token, id, body = { paidAt: "2026-11-22T10:30:00Z", reference: "UTR123", remarks: "Bank transfer" }) =>
  api.post(`/api/reimbursements/${id}/pay`, { token, body });
const reject = (token, id, reason = "No receipt") => api.post(`/api/reimbursements/${id}/reject`, { token, body: { reason } });
const notices = (userId, relatedId) => Notification.find({ userId, relatedId }).lean();

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  Reimbursement = require("../models/Reimbursement");
  ReimbursementAudit = require("../models/ReimbursementAudit");
  Notification = require("../models/Notification");
  member = await createUser(api, w.adminC, { username: `rbm${w.tag}`, firstName: "Mem", lastName: "Payer", role: "member" }, { tools: false });
  await grant(w.adminC, member, { reimbursements: true, "reimbursementsApprove": true, "reimbursementsReject": true });
  teacher = await createUser(api, w.adminA, { username: `rbt${w.tag}`, firstName: "Tea", lastName: "Claim", role: "teacher" });
  await grant(w.adminA, teacher, { reimbursements: true });
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("raising a request", () => {
  test("approvers: one or two different Admin, Manager or Member accounts, never the requester", async () => {
    const approvers = (value) => raise(w.e1.token, { approvers: value });
    assert.match((await approvers(undefined)).body.message, /at least one approver/);
    assert.match((await approvers([])).body.message, /at least one approver/);
    assert.match((await approvers([w.manager.user._id, member.user._id, w.manager.user._id])).body.message, /at most two/);
    assert.match((await approvers([w.manager.user._id, w.manager.user._id])).body.message, /different/);
    assert.equal((await approvers([w.e2.user._id])).status, 400, "an employee can't decide requests");
    assert.equal((await approvers([w.adminA])).status, 400);
    assert.equal((await approvers([w.teacher1.user._id])).status, 400, "someone from another organization");
    assert.match((await raise(w.manager.token, { approvers: [w.manager.user._id] })).body.message, /your own/);
  });

  test("details and files are checked", async () => {
    const approvers = [w.manager.user._id];
    assert.equal((await raise(w.e1.token, { approvers, title: "" })).status, 400);
    assert.equal((await raise(w.e1.token, { approvers, amount: "-5" })).status, 400);
    assert.equal((await raise(w.e1.token, { approvers, expenseDate: "2099-01-01" })).status, 400);
    assert.equal((await raise(w.e1.token, { approvers, expenseDate: "not a date" })).status, 400);
    const exe = new Blob([Buffer.from("MZ fake")], { type: "application/x-msdownload" });
    assert.equal((await raise(w.e1.token, { approvers }, [[exe, "tool.exe"]])).status, 400);
    const disguised = new Blob([Buffer.from("<html></html>")], { type: "application/pdf" });
    assert.equal((await raise(w.e1.token, { approvers }, [[disguised, "bill.pdf"]])).status, 400);
    const six = Array.from({ length: 6 }, (_, i) => [pdf(), `r${i}.pdf`]);
    assert.equal((await raise(w.e1.token, { approvers }, six)).status, 400);
  });

  test("students can't raise requests or be approvers, in any organization", async () => {
    assert.equal((await raise(w.s1.token, { approvers: [w.adminA] })).status, 403);
    assert.equal((await api.get("/api/reimbursements/approvers", { token: w.s1.token })).status, 403);
    const catalog = await ok(api.get("/api/tool-access/catalog?role=student", { token: w.adminA }));
    assert.ok(!catalog.permissions.some((p) => p.key.startsWith("reimbursements")));
  });

  test("a valid request gets a number, its approvers are told once each", async () => {
    const created = await ok(raise(w.e1.token, { approvers: [w.manager.user._id, member.user._id] }, [[pdf(), "bill.pdf"], [pdf(), "ticket.pdf"]]), 201);
    assert.match(created.requestNo, /^RB-\d{5}$/);
    assert.equal(created.requesterName, "Emp One");
    assert.equal(created.status, "pending");
    assert.equal(created.files.length, 2);
    assert.deepEqual(created.approvers, [w.manager.user._id, member.user._id]);
    for (const person of [w.manager, member]) assert.equal((await notices(person.user._id, created._id)).length, 1);
    const next = await ok(raise(w.e1.token, { approvers: [w.manager.user._id] }), 201);
    assert.notEqual(next.requestNo, created.requestNo);
  });

  test("the approvers list offers only people who can decide", async () => {
    const people = await ok(api.get("/api/reimbursements/approvers", { token: w.e1.token }));
    const ids = people.map((p) => p._id);
    assert.ok(ids.includes(w.manager.user._id) && ids.includes(member.user._id));
    assert.ok(!ids.includes(w.e2.user._id) && !ids.includes(w.e1.user._id));
  });

  test("academies use reimbursements too", async () => {
    const created = await ok(raise(teacher.token, { approvers: [(await ok(api.get("/api/reimbursements/approvers", { token: teacher.token })))[0]._id] }), 201);
    assert.equal(created.status, "pending");
    assert.equal((await raise(w.teacher1.token, { approvers: [created.approvers[0]] })).status, 403, "only once the admin gives the permission");
  });
});

describe("the decision", () => {
  let claim;
  before(async () => {
    claim = await ok(raise(w.e1.token, { title: "Hotel", amount: "1200", approvers: [w.manager.user._id, member.user._id] }, [[pdf(), "hotel.pdf"]]), 201);
  });

  test("only an approver with the permission decides, never the requester", async () => {
    assert.equal((await pay(w.e1.token, claim._id)).status, 403);
    assert.equal((await pay(w.e2.token, claim._id)).status, 403, "no Mark as Paid permission");
    assert.equal((await pay(w.adminA, claim._id)).status, 404, "another organization");
    assert.equal((await pay(w.manager.token, claim._id, { reference: "x" })).status, 400, "payment date is required");
    assert.equal((await reject(w.manager.token, claim._id, "  ")).status, 400, "a reason is required");
  });

  test("two approvers acting at once: exactly one wins, nothing is overwritten", async () => {
    const [a, b] = await Promise.all([pay(w.manager.token, claim._id), reject(member.token, claim._id, "Duplicate")]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const winner = a.status === 200 ? a.body : b.body;
    const stored = await Reimbursement.findById(claim._id).lean();
    assert.equal(stored.status, winner.status);
    assert.equal(String(stored.decision.by), winner.status === "paid" ? w.manager.user._id : member.user._id);
    claim = stored;
  });

  test("an admin can't overwrite a completed decision", async () => {
    assert.equal((await pay(w.adminC, claim._id)).status, 409);
    assert.equal((await reject(w.adminC, claim._id)).status, 409);
    assert.equal((await api.put(`/api/reimbursements/${claim._id}/approvers`, { token: w.adminC, body: { approvers: [member.user._id] } })).status, 409);
  });

  test("the requester and the other approver are told once", async () => {
    const decidedBy = String(claim.decision.by);
    const other = decidedBy === w.manager.user._id ? member : w.manager;
    const requesterNotes = (await notices(w.e1.user._id, claim._id)).filter((n) => /paid|rejected/i.test(n.title));
    assert.equal(requesterNotes.length, 1);
    assert.equal((await notices(other.user._id, claim._id)).filter((n) => n.title === "Reimbursement settled").length, 1);
    assert.equal((await notices(decidedBy, claim._id)).filter((n) => n.title === "Reimbursement settled").length, 0);
  });

  test("payment details are kept and the request's activity is an append-only log", async () => {
    const fresh = await ok(raise(w.e1.token, { title: "Fuel", approvers: [member.user._id] }), 201);
    const paid = await ok(pay(member.token, fresh._id, { paidAt: "2026-11-23T08:15:00Z", paidBy: "Accounts desk", reference: "NEFT-77", remarks: "Monthly run" }));
    assert.equal(paid.status, "paid");
    assert.deepEqual([paid.decision.paidBy, paid.decision.reference, paid.decision.remarks], ["Accounts desk", "NEFT-77", "Monthly run"]);
    assert.equal(new Date(paid.decision.paidAt).toISOString(), "2026-11-23T08:15:00.000Z");
    const detail = await ok(api.get(`/api/reimbursements/${fresh._id}`, { token: w.e1.token }));
    assert.deepEqual(detail.activity.map((a) => a.action), ["submitted", "paid"]);
    assert.equal(detail.canPay, false);
    const entry = await ReimbursementAudit.findOne({ reimbursementId: fresh._id });
    await assert.rejects(ReimbursementAudit.updateOne({ _id: entry._id }, { details: "edited" }));
    await assert.rejects(ReimbursementAudit.deleteMany({ reimbursementId: fresh._id }));
    entry.details = "edited";
    await assert.rejects(entry.save());
    assert.equal(await ReimbursementAudit.countDocuments({ reimbursementId: fresh._id }), 2);
  });

  test("a request from the earlier workflow can still be settled by its assignee", async () => {
    const old = await Reimbursement.create({
      userId: w.e2.user._id, organizationId: w.C.organization._id, type: "Food", amount: 90, description: "Old lunch",
      status: "pending_manager", assignedTo: w.manager.user._id,
    });
    assert.equal((await reject(w.manager.token, old._id, "Too old")).status, 200);
    assert.equal((await Reimbursement.findById(old._id).lean()).status, "rejected");
  });
});

describe("changing approvers", () => {
  test("needs the permission, keeps the rules, and tells only the new approver", async () => {
    const claim = await ok(raise(w.e1.token, { title: "Parking", approvers: [w.manager.user._id] }), 201);
    const change = (token, approvers) => api.put(`/api/reimbursements/${claim._id}/approvers`, { token, body: { approvers } });
    assert.equal((await change(w.e1.token, [member.user._id])).status, 403);
    assert.equal((await change(w.adminC, [w.e1.user._id])).status, 400, "never the requester");
    const updated = await ok(change(w.adminC, [w.manager.user._id, member.user._id]));
    assert.deepEqual(updated.approvers, [w.manager.user._id, member.user._id]);
    assert.equal((await notices(member.user._id, claim._id)).length, 1);
    assert.equal((await notices(w.manager.user._id, claim._id)).length, 1, "the existing approver isn't told again");
  });
});

describe("lists, reports and profile", () => {
  test("tabs, filters, search and paging", async () => {
    const mine = await list(w.e1.token, "?tab=mine");
    assert.ok(mine.total >= 5 && mine.items.every((c) => c.userId._id === w.e1.user._id));
    assert.equal(mine.totals.count, mine.total, "everyone gets totals of their own requests");
    assert.equal((await list(w.e1.token)).totals, undefined, "other totals need Reimbursement Reports");
    const assigned = await list(member.token, "?tab=assigned");
    assert.ok(assigned.items.length && assigned.items.every((c) => c.approvers.some((a) => a._id === member.user._id)));
    assert.ok((await list(member.token, "?tab=paid")).items.every((c) => c.status === "paid"));
    assert.ok((await list(w.adminC, "?tab=rejected")).items.every((c) => c.status === "rejected"));
    assert.ok((await list(w.adminC, "?tab=pending")).items.every((c) => c.status === "pending"));
    const hotel = await list(w.adminC, "?q=hotel");
    assert.deepEqual(hotel.items.map((c) => c.title), ["Hotel"]);
    assert.ok((await list(w.adminC, "?category=Food")).items.every((c) => c.type === "Food"));
    assert.equal((await list(w.adminC, `?requester=${w.e2.user._id}`)).total, 1);
    assert.equal((await list(w.adminC, "?expenseFrom=2030-01-01")).total, 0);
    assert.ok((await list(w.adminC, `?approver=${member.user._id}&expenseFrom=2026-11-20&expenseTo=2026-11-20`)).total >= 1);
    assert.equal((await api.get("/api/reimbursements?requester=nope", { token: w.adminC })).status, 400);
    const e2 = await list(w.e2.token);
    assert.ok(e2.items.every((c) => c.userId._id === w.e2.user._id), "an employee sees only their own");
  });

  test("See All Requests and Reimbursement Reports", async () => {
    assert.equal((await api.get("/api/reimbursements/export", { token: w.e2.token })).status, 403);
    await grant(w.adminC, w.e2, { "reimbursementsViewAll": true, "reimbursementsViewReports": true });
    const all = await list(w.e2.token);
    assert.ok(all.items.some((c) => c.userId._id === w.e1.user._id));
    assert.ok(all.totals.count === all.total && all.totals.paid.count >= 1);
    const rows = await ok(api.get("/api/reimbursements/export?tab=paid", { token: w.e2.token }));
    assert.ok(rows.length >= 1 && rows.every((r) => r.status === "paid" && r.requester && r.paidAt));
  });

  test("the requester's profile summary", async () => {
    const own = await ok(api.get(`/api/reimbursements/people/${w.e1.user._id}/summary`, { token: w.e1.token }));
    assert.ok(own.totals.count >= 5 && own.requests.length === own.totals.count);
    assert.ok(own.activity.some((a) => a.action === "paid"));
    assert.ok(own.requests.some((r) => r.files.length === 2));
    assert.equal((await api.get(`/api/reimbursements/people/${w.e1.user._id}/summary`, { token: w.manager.token })).status, 404);
    assert.equal((await api.get(`/api/reimbursements/people/${w.e1.user._id}/summary`, { token: w.adminB })).body.totals?.count ?? 0, 0);
  });

  test("attachments download only for people who can see the request", async () => {
    const claim = (await list(w.e1.token, "?q=hotel")).items[0];
    const url = `/api/reimbursements/${claim._id}/files/${claim.files[0]._id}`;
    for (const token of [w.e1.token, w.manager.token, w.adminC]) {
      const res = await api.get(url, { token });
      assert.equal(res.status, 200);
      assert.ok(res.raw.toString("latin1").startsWith("%PDF"));
    }
    assert.equal((await api.get(url, { token: w.adminA })).status, 404);
  });
});

describe("permission lists saved before the split", () => {
  test("a list with only Reimbursements keeps raising and seeing own requests", () => {
    const employee = { role: "employee", access: ["workforce", "reimbursements"] };
    assert.equal(can(employee, "reimbursementsCreate"), true);
    assert.equal(can(employee, "reimbursementsViewOwn"), true);
    assert.equal(can(employee, "reimbursementsApprove"), false);
    const manager = { role: "manager", access: ["workforce", "reimbursements"] };
    assert.equal(can(manager, "reimbursementsApprove"), true);
  });

  test("switching off every part switches the page off too, so the upgrade never brings them back", () => {
    const employee = { role: "employee", access: ["workforce", "reimbursements"] };
    const next = applyChoices(employee, "company", { "reimbursementsCreate": false, "reimbursementsViewOwn": false, "reimbursementsEditOwn": false, "reimbursementsCancelOwn": false });
    assert.ok(!next.includes("reimbursements"));
    assert.equal(can({ ...employee, access: next }, "reimbursementsCreate"), false);
  });
});
