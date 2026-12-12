const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const personal = (token) => ok(api.get("/api/dashboard/personal?period=daily", { token }));

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  // A second, all-day session; the policy that matches the time of the check-in is the one used.
  await ok(api.post("/api/policy", { token: w.adminC, body: { name: "Day", startTime: "00:00", endTime: "23:59", lateThreshold: "23:58", attendanceCutoffTime: "23:59", autoApprovalTime: "23:59" } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

describe("personal attendance on every dashboard", () => {
  test("every role checks in and out from the dashboard's data, once each, with the worked time", async () => {
    for (const [who, token] of [["admin", w.adminA], ["teacher", w.teacher1.token], ["manager", w.manager.token], ["employee", w.e1.token], ["student", w.s2.token]]) {
      const before = await personal(token);
      assert.equal(before.todayStatus, "not_marked", who);
      assert.equal(before.hasActiveSession, false, who);

      await ok(api.post("/api/attendance/mark", { token, body: {} }), 201);
      const open = await personal(token);
      assert.equal(open.hasActiveSession, true, `${who} is checked in`);
      assert.equal(open.todaySessions.length, 1);
      assert.ok(open.todaySessions[0].checkIn && !open.todaySessions[0].checkOut);
      assert.equal(open.todaySessions[0].checkInSource, "app");
      assert.ok(open.todayWorkedMinutes >= 0);
      assert.equal(open.todayEarlyDeparture, false, "not while still checked in");

      const again = await api.post("/api/attendance/mark", { token, body: {} });
      assert.equal(again.status, 400, `${who}: no second check-in while one is open`);

      await ok(api.post("/api/attendance/checkout", { token, body: {} }));
      const closed = await personal(token);
      assert.equal(closed.hasActiveSession, false, `${who} is checked out`);
      assert.ok(closed.todaySessions[0].checkOut);
      assert.equal(closed.todaySessions[0].checkOutSource, "app");
      assert.ok([400, 404].includes((await api.post("/api/attendance/checkout", { token, body: {} })).status), `${who}: no second check-out`);
    }
  });

  test("the policy's end time decides an early departure; employees wait for approval", async () => {
    const e1 = await personal(w.e1.token);
    const [record] = await ok(api.get("/api/attendance/my", { token: w.e1.token }));
    assert.ok(e1.todayPolicy?.endTime, "the session's policy is shown");
    assert.equal(e1.todayPolicy.name, record.policyId.name);
    assert.equal(e1.todayEarlyDeparture, record.checkOutTime < e1.todayPolicy.endTime, "left before the policy's end time");
    assert.equal(e1.todayStatus, "pending", "an employee's check-in waits for their manager");
  });

  test("a person with two roles has one attendance record, whichever role they act in", async () => {
    await ok(api.put(`/api/users/${w.teacher1.user._id}`, { token: w.adminA, body: { extraRoles: ["manager"] } }));
    const switched = await ok(api.post("/api/auth/active-role", { token: w.teacher1.token, body: { role: "manager" } }));
    const asManager = await personal(switched.token);
    const asTeacher = await personal(w.teacher1.token);
    assert.deepEqual(asManager.todaySessions, asTeacher.todaySessions, "the same day, the same sessions");
    await ok(api.post("/api/attendance/mark", { token: switched.token, body: {} }));
    assert.equal((await api.post("/api/attendance/mark", { token: w.teacher1.token, body: {} })).status, 400, "the open session blocks the other role too");
    await ok(api.post("/api/attendance/checkout", { token: w.teacher1.token, body: {} }));
    assert.equal((await personal(switched.token)).todaySessions.length, 2);
  });

  test("staff corrections show in the person's own audit trail, and nowhere else", async () => {
    const today = (await personal(w.s1.token)).todayStatus;
    assert.equal(today, "not_marked");
    await ok(api.post("/api/attendance/mark-for-user", { token: w.teacher1.token, body: { userId: w.s1.user._id, status: "present" } }), 201);
    await ok(api.post("/api/attendance/mark-for-user", { token: w.teacher1.token, body: { userId: w.s1.user._id, status: "late" } }));

    const mine = await ok(api.get("/api/attendance/my/corrections", { token: w.s1.token }));
    assert.equal(mine.length, 2);
    assert.equal(mine[0].previousStatus, "present");
    assert.equal(mine[0].newStatus, "late");
    assert.equal(mine[0].by, "Tea One");
    const s1Record = (await personal(w.s1.token));
    assert.equal(s1Record.todayStatus, "late");
    assert.equal(s1Record.todaySource, "manual", "marked by staff");

    const other = await ok(api.get("/api/attendance/my/corrections", { token: w.s2.token }));
    assert.ok(!other.some((h) => mine.some((m) => m._id === h._id)), "another student never sees them");
    assert.equal((await api.get(`/api/attendance/history?userId=${w.s1.user._id}`, { token: w.s1.token })).status, 403, "the staff audit stays staff-only");
  });

  test("own history by date range; bad dates are refused; nobody edits their own record", async () => {
    const all = await ok(api.get("/api/attendance/my", { token: w.s2.token }));
    const ranged = await ok(api.get(`/api/attendance/my?from=2000-01-01&to=2999-12-31`, { token: w.s2.token }));
    assert.equal(ranged.length, all.length);
    assert.equal((await ok(api.get("/api/attendance/my?from=2000-01-01&to=2000-01-31", { token: w.s2.token }))).length, 0);
    assert.equal((await api.get("/api/attendance/my?from=nope", { token: w.s2.token })).status, 400);
    assert.equal((await api.get("/api/attendance/my?from=2026-02-01&to=2026-01-01", { token: w.s2.token })).status, 400);
    assert.equal((await api.get("/api/attendance/my/corrections?to=bad", { token: w.s2.token })).status, 400);

    // A student cannot mark or approve their own attendance.
    assert.equal((await api.post("/api/attendance/mark-for-user", { token: w.s2.token, body: { userId: w.s2.user._id, status: "present" } })).status, 403);
    const record = all[0];
    assert.equal((await api.put(`/api/attendance/${record._id}/approve`, { token: w.s2.token, body: { status: "present" } })).status, 403);
    assert.equal((await api.del(`/api/attendance/${record._id}`, { token: w.s2.token })).status, 403);
  });

  test("a location-required organization still refuses a check-in without coordinates", async () => {
    await ok(api.put("/api/organizations/my/location", { token: w.adminC, body: { latitude: 24.8607, longitude: 67.0011, allowedRadius: 100, isLocationRestrictionEnabled: true } }));
    assert.equal((await api.post("/api/attendance/mark", { token: w.e2.token, body: {} })).status, 403);
    assert.equal((await personal(w.e2.token)).todayStatus, "not_marked", "nothing was recorded");
    await ok(api.post("/api/attendance/mark", { token: w.e2.token, body: { latitude: 24.8607, longitude: 67.0011 } }), 201);
    assert.equal((await personal(w.e2.token)).hasActiveSession, true);
  });
});
