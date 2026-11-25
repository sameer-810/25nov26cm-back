const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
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

const manual = (person, body) => api.post("/api/timetracking", { token: person.token || person, body: { taskName: "Client call", ...body } });
const report = async (person, date) => (await api.get(`/api/timetracking/report?startDate=${date}&endDate=${date}`, { token: person.token })).body;

describe("timer", () => {
  test("runs on the server clock, one at a time, and counts without approval", async () => {
    const start = await api.post("/api/timetracking/timer/start", { token: w.e1.token, body: { taskName: "Coding", startTime: "01:00" } });
    assert.equal(start.status, 201, JSON.stringify(start.body));
    assert.equal(start.body.status, "running");
    assert.notEqual(start.body.startTime, "01:00", "the client can't choose the start time");
    assert.equal((await api.post("/api/timetracking/timer/start", { token: w.e1.token, body: { taskName: "Again" } })).status, 409);
    assert.equal((await api.get("/api/timetracking/timer", { token: w.e1.token })).body._id, start.body._id);

    const stop = await api.post("/api/timetracking/timer/stop", { token: w.e1.token, body: {} });
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    assert.equal(stop.body.status, "approved");
    assert.equal(stop.body.source, "timer");
    assert.ok(stop.body.duration >= 1);
    assert.deepEqual(stop.body.history.map((h) => h.action), ["started", "stopped"]);
    assert.equal((await api.post("/api/timetracking/timer/stop", { token: w.e1.token, body: {} })).status, 404);
    assert.equal((await api.get("/api/timetracking/timer", { token: w.e1.token })).body, null);
  });
});

describe("manual entries and approval", () => {
  const date = "2026-10-05";

  test("a manual entry waits for approval and doesn't count until approved", async () => {
    const made = await manual(w.e1, { date, startTime: "09:00", endTime: "11:30", category: "Support" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.status, "pending");
    assert.equal(made.body.duration, 150);
    let r = await report(w.e1, date);
    assert.equal(r.totalMinutes, 0);
    assert.equal(r.pendingMinutes, 150);

    const queue = await api.get(`/api/timetracking/approvals?status=pending&startDate=${date}&endDate=${date}`, { token: w.manager.token });
    assert.equal(queue.status, 200);
    assert.ok(queue.body.some((e) => e._id === made.body._id));

    const ok = await api.post(`/api/timetracking/${made.body._id}/approve`, { token: w.manager.token, body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, "approved");
    assert.deepEqual(ok.body.history.map((h) => h.action), ["submitted", "approved"]);
    r = await report(w.e1, date);
    assert.equal(r.totalMinutes, 150);
    assert.equal(r.pendingMinutes, 0);
    assert.equal((await api.post(`/api/timetracking/${made.body._id}/approve`, { token: w.manager.token, body: {} })).status, 400, "reviewed once only");

    const logs = await api.get("/api/activity-logs?limit=50", { token: w.adminC });
    assert.ok((logs.body.logs || logs.body).some((l) => l.action === "time_entry_approved"));
  });

  test("rejecting needs a reason; a corrected entry goes back for approval", async () => {
    const made = await manual(w.e2, { date, startTime: "13:00", endTime: "14:00" });
    assert.equal((await api.post(`/api/timetracking/${made.body._id}/reject`, { token: w.manager.token, body: {} })).status, 400);
    const rejected = await api.post(`/api/timetracking/${made.body._id}/reject`, { token: w.manager.token, body: { reason: "Wrong project" } });
    assert.equal(rejected.body.status, "rejected");
    assert.equal(rejected.body.rejectionReason, "Wrong project");
    assert.equal((await report(w.e2, date)).rejectedMinutes, 60);

    const fixed = await api.put(`/api/timetracking/${made.body._id}`, { token: w.e2.token, body: { taskName: "Client call (project B)" } });
    assert.equal(fixed.body.status, "pending");
    assert.equal(fixed.body.rejectionReason, "");
    assert.deepEqual(fixed.body.history.map((h) => h.action), ["submitted", "rejected", "resubmitted"]);
  });

  test("changing the hours of an approved entry sends it back for approval", async () => {
    const made = await manual(w.e1, { date, startTime: "16:00", endTime: "17:00" });
    await api.post(`/api/timetracking/${made.body._id}/approve`, { token: w.manager.token, body: {} });
    const moved = await api.put(`/api/timetracking/${made.body._id}`, { token: w.e1.token, body: { startTime: "16:00", endTime: "18:00" } });
    assert.equal(moved.body.status, "pending");
    assert.equal(moved.body.duration, 120);
  });

  test("only someone who supervises the person can approve, never their own time", async () => {
    const mine = await manual(w.manager, { date, startTime: "08:00", endTime: "09:00" });
    assert.equal((await api.post(`/api/timetracking/${mine.body._id}/approve`, { token: w.manager.token, body: {} })).status, 403);
    const theirs = await manual(w.e1, { date, startTime: "19:00", endTime: "20:00" });
    assert.equal((await api.post(`/api/timetracking/${theirs.body._id}/approve`, { token: w.e2.token, body: {} })).status, 403, "an employee can't approve");
    assert.equal((await api.post(`/api/timetracking/${theirs.body._id}/approve`, { token: w.adminA, body: {} })).status, 404, "another organization can't see it");
    assert.equal((await api.get("/api/timetracking/approvals", { token: w.e2.token })).status, 403);
    // The org admin approves anyone in the organization, including the manager.
    assert.equal((await api.post(`/api/timetracking/${mine.body._id}/approve`, { token: w.adminC, body: {} })).status, 200);
  });

  test("the Approve Manual Time permission can be given to an employee", async () => {
    const theirs = await manual(w.e2, { date, startTime: "21:00", endTime: "22:00" });
    assert.equal((await api.put(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.adminC, body: { permissions: { timeApproval: true } } })).status, 200);
    assert.equal((await api.post(`/api/timetracking/${theirs.body._id}/approve`, { token: w.e1.token, body: {} })).status, 200);
    await api.put(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.adminC, body: { permissions: { timeApproval: false } } });
  });

  test("future dates, overlaps and duplicates are refused; a rejected entry frees its time", async () => {
    assert.equal((await manual(w.e2, { date: "2099-01-01", startTime: "09:00", endTime: "10:00" })).status, 400);
    const first = await manual(w.e2, { date: "2026-10-06", startTime: "09:00", endTime: "10:00" });
    assert.equal((await manual(w.e2, { date: "2026-10-06", startTime: "09:00", endTime: "10:00" })).status, 409, "an exact duplicate");
    assert.equal((await manual(w.e2, { date: "2026-10-06", startTime: "09:30", endTime: "10:30" })).status, 409);
    await api.post(`/api/timetracking/${first.body._id}/reject`, { token: w.manager.token, body: { reason: "Duplicate" } });
    assert.equal((await manual(w.e2, { date: "2026-10-06", startTime: "09:30", endTime: "10:30" })).status, 201);
  });

  test("an approved manual entry can't be deleted by its owner, only by a manager", async () => {
    const made = await manual(w.e1, { date: "2026-10-07", startTime: "09:00", endTime: "10:00" });
    await api.post(`/api/timetracking/${made.body._id}/approve`, { token: w.manager.token, body: {} });
    assert.equal((await api.del(`/api/timetracking/${made.body._id}`, { token: w.e1.token })).status, 403);
    assert.equal((await api.del(`/api/timetracking/${made.body._id}`, { token: w.manager.token })).status, 200);
  });

  test("every manual entry waits for approval, an org admin's too; timer time is approved at once", async () => {
    const made = await manual(w.adminC, { date: "2026-10-08", startTime: "09:00", endTime: "10:00", status: "approved", source: "timer" });
    assert.equal(made.body.status, "pending", "the client can't choose the status");
    assert.equal(made.body.source, "manual", "the client can't choose the source");
    let report = await api.get("/api/timetracking/report?startDate=2026-10-08&endDate=2026-10-08", { token: w.adminC });
    assert.equal(report.body.totalMinutes, 0);
    assert.equal(report.body.pendingMinutes, 60);
    // Nobody is above the org admin, so their own queue holds it and they review it there.
    const queue = await api.get("/api/timetracking/approvals?status=pending", { token: w.adminC });
    assert.ok(queue.body.some((e) => e._id === made.body._id));
    assert.equal((await api.post(`/api/timetracking/${made.body._id}/approve`, { token: w.adminC, body: {} })).status, 200);
    report = await api.get("/api/timetracking/report?startDate=2026-10-08&endDate=2026-10-08", { token: w.adminC });
    assert.equal(report.body.totalMinutes, 60);
    assert.equal(report.body.pendingMinutes, 0);

    const rejected = await manual(w.adminC, { date: "2026-10-08", startTime: "11:00", endTime: "11:30" });
    assert.equal((await api.post(`/api/timetracking/${rejected.body._id}/reject`, { token: w.adminC, body: { reason: "Wrong day" } })).status, 200);
    report = await api.get("/api/timetracking/report?startDate=2026-10-08&endDate=2026-10-08", { token: w.adminC });
    assert.equal(report.body.totalMinutes, 60, "rejected time is left out");

    // Changing the hours of an approved entry sends it back for review, for an admin as well.
    const edited = await api.put(`/api/timetracking/${made.body._id}`, { token: w.adminC, body: { endTime: "10:15" } });
    assert.equal(edited.body.status, "pending");

    const started = await api.post("/api/timetracking/timer/start", { token: w.adminC, body: { taskName: "Timer task" } });
    assert.equal(started.status, 201);
    const stopped = await api.post("/api/timetracking/timer/stop", { token: w.adminC, body: {} });
    assert.equal(stopped.body.status, "approved");
    assert.equal(stopped.body.source, "timer");
  });
});
