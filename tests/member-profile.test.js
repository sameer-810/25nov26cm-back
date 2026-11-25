const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { startServer, makeClient, buildWorld, login, hasCloudinary } = require("./helpers");

let server;
let api;
let w;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const profile = (token, person, query = "") => api.get(`/api/members/${person.user._id}/profile${query}`, { token });

describe("sessions", () => {
  test("signing in starts a session and signing out ends it", async () => {
    const { token } = await login(api, w.e2.user.username, w.e2.password);
    await ok(api.post("/api/auth/logout", { token, body: {} }));
    const p = await ok(profile(w.adminC, w.e2));
    assert.ok(p.sections.sessions.count >= 2, "the world's login and this one");
    assert.ok(p.sections.sessions.sessions.some((s) => s.signedOut));
    assert.ok(p.sections.sessions.sessions.some((s) => !s.signedOut));
  });

  test("a signed-out token is refused; the person's other devices stay signed in", async () => {
    const { token } = await login(api, w.e2.user.username, w.e2.password);
    assert.equal((await api.get("/api/auth/me", { token })).status, 200);
    await ok(api.post("/api/auth/logout", { token, body: {} }));
    assert.equal((await api.get("/api/auth/me", { token })).status, 401, "the signed-out token no longer works");
    assert.equal((await api.get("/api/auth/me", { token: w.e2.token })).status, 200, "another session is untouched");
  });
});

describe("member profile", () => {
  const day = "2026-10-15";

  before(async () => {
    // Time: one approved and one pending manual entry, outside and inside the range.
    const a = await ok(api.post("/api/timetracking", { token: w.e1.token, body: { taskName: "Calls", date: day, startTime: "09:00", endTime: "11:00" } }), 201);
    await ok(api.post(`/api/timetracking/${a._id}/approve`, { token: w.manager.token, body: {} }));
    await ok(api.post("/api/timetracking", { token: w.e1.token, body: { taskName: "Report", date: day, startTime: "12:00", endTime: "12:30" } }), 201);
    await ok(api.post("/api/timetracking", { token: w.e1.token, body: { taskName: "Older", date: "2026-09-01", startTime: "09:00", endTime: "10:00" } }), 201);
    // CRM: a lead assigned to e1 with a call logged by e1.
    const lead = await ok(api.post("/api/enquiries", { token: w.adminC, body: { name: "Profile Lead", phone: "9111100001", assignedTo: w.e1.user._id } }), 201);
    await ok(api.post(`/api/enquiries/${lead._id}/notes`, { token: w.e1.token, body: { body: "Spoke to them", kind: "call", outcome: "connected" } }), 201);
    // Tickets: e1 raises one.
    await ok(api.post("/api/tickets", { token: w.e1.token, body: { subject: "Printer", description: "Broken printer on floor 2" } }), 201);
  });

  test("the admin sees every section, and totals match the records", async () => {
    const p = await ok(profile(w.adminC, w.e1, `?from=${day}&to=${day}`));
    assert.equal(p.member.username, w.e1.user.username);
    assert.equal(p.sections.timeTracking.approvedMinutes, 120, "only approved time, only in the range");
    assert.equal(p.sections.timeTracking.manual.pending, 1);
    assert.equal(p.sections.timeTracking.manual.approved, 1);
    assert.deepEqual(p.sections.timeTracking.daily, [{ date: day, minutes: 120 }]);
    assert.ok(p.sections.attendance);
    assert.equal(p.sections.leads.currentlyOwned, 1);
    assert.equal(p.sections.tickets.currentlyAssigned >= 0, true);
    assert.equal(p.sections.progress, undefined, "student sections only for students");

    const all = await ok(profile(w.adminC, w.e1));
    assert.equal(all.sections.timeTracking.manual.total, 3);
    assert.equal(all.sections.leads.calls, 1);
    assert.equal(all.sections.tickets.raised, 1);
  });

  test("a manager sees their team; colleagues and other organizations don't", async () => {
    assert.equal((await profile(w.manager.token, w.e1)).status, 200);
    assert.equal((await profile(w.e2.token, w.e1)).status, 404);
    assert.equal((await profile(w.adminA, w.e1)).status, 404);
    assert.equal((await profile(w.e1.token, w.e1)).status, 200, "anyone may open their own");
  });

  test("a teacher sees only their own students, with progress and MCQ", async () => {
    const p = await ok(profile(w.teacher1.token, w.s1));
    assert.ok(p.sections.progress);
    assert.ok(p.sections.mcq);
    assert.equal(p.sections.leads, undefined);
    assert.equal((await profile(w.teacher1.token, w.s2)).status, 404);
    assert.equal((await profile(w.s1.token, w.s2)).status, 404);
  });

  test("the Excel export carries the same numbers", async () => {
    const res = await api.get(`/api/members/${w.e1.user._id}/profile.xlsx?from=${day}&to=${day}`, { token: w.adminC });
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.raw);
    const rows = [];
    wb.getWorksheet("Summary").eachRow((r) => rows.push(r.values.slice(1).map(String)));
    assert.deepEqual(rows.find((r) => r[0] === "Approved working hours"), ["Approved working hours", "2"]);
    assert.equal((await api.get(`/api/members/${w.e1.user._id}/profile.xlsx`, { token: w.e2.token })).status, 404);
  });

  test("bad dates are refused", async () => {
    assert.equal((await profile(w.adminC, w.e1, "?from=2026-10-20&to=2026-10-01")).status, 400);
    assert.equal((await profile(w.adminC, w.e1, "?from=nope")).status, 400);
  });

  test("a photo can be set by the person or an admin, not by others", { skip: !hasCloudinary() && "Cloudinary not configured" }, async () => {
    const png = Buffer.from("89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D49444154789C6360000002000154A24F5D0000000049454E44AE426082", "hex");
    const form = () => { const f = new FormData(); f.append("photo", new Blob([png], { type: "image/png" }), "me.png"); return f; };
    assert.equal((await api.post(`/api/members/${w.e1.user._id}/photo`, { token: w.e2.token, form: form() })).status, 403);
    const saved = await ok(api.post(`/api/members/${w.e1.user._id}/photo`, { token: w.adminC, form: form() }));
    assert.match(saved.photoUrl, /^https:\/\//);
    assert.equal((await ok(profile(w.adminC, w.e1))).member.photoUrl, saved.photoUrl);
  });
});
