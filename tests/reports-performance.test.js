const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { startServer, makeClient, buildWorld } = require("./helpers");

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
  const a = await ok(api.post("/api/timetracking", { token: w.e1.token, body: { taskName: "Calls", date: "2026-10-10", startTime: "09:00", endTime: "12:00" } }), 201);
  await ok(api.post(`/api/timetracking/${a._id}/approve`, { token: w.manager.token, body: {} }));
  const b = await ok(api.post("/api/timetracking", { token: w.e2.token, body: { taskName: "Filing", date: "2026-10-10", startTime: "09:00", endTime: "10:00" } }), 201);
  await ok(api.post(`/api/timetracking/${b._id}/reject`, { token: w.manager.token, body: { reason: "Not this week" } }));
});

after(async () => {
  if (server) await server.stop();
});

describe("performance report", () => {
  test("the admin gets one row per person with the period's numbers", async () => {
    const rows = await ok(api.get("/api/performance?from=2026-10-01&to=2026-10-31", { token: w.adminC }));
    const e1 = rows.find((r) => r.username === w.e1.user.username);
    const e2 = rows.find((r) => r.username === w.e2.user.username);
    assert.equal(e1.approvedMinutes, 180);
    assert.equal(e2.approvedMinutes, 0);
    assert.equal(e2.manualRejected, 1);
    assert.ok(rows.some((r) => r.role === "manager"));
    assert.ok(!rows.some((r) => r.role === "org_admin"));
    const none = await ok(api.get("/api/performance?from=2026-11-01&to=2026-11-30", { token: w.adminC }));
    assert.equal(none.find((r) => r.username === w.e1.user.username).approvedMinutes, 0, "dates apply");
  });

  test("a manager sees only their team; others need the permission", async () => {
    const rows = await ok(api.get("/api/performance", { token: w.manager.token }));
    assert.ok(rows.every((r) => r.role === "employee"));
    assert.equal((await api.get("/api/performance", { token: w.e1.token })).status, 403);
    assert.equal((await api.get("/api/performance", { token: w.s1.token })).status, 403);
    await ok(api.put(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.adminC, body: { permissions: { performanceReports: true } } }));
    assert.equal((await api.get("/api/performance", { token: w.e1.token })).status, 200);
    await ok(api.put(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.adminC, body: { permissions: { performanceReports: false } } }));
  });

  test("a role filter narrows the rows and never widens a manager's scope", async () => {
    const teachers = await ok(api.get("/api/performance?role=teacher", { token: w.adminA }));
    assert.ok(teachers.length >= 2 && teachers.every((r) => r.role === "teacher"));
    assert.ok("lecturesTaught" in teachers[0]);
    assert.deepEqual(await ok(api.get("/api/performance?role=manager", { token: w.manager.token })), []);
  });

  test("the Excel export has the rows and the approval history", async () => {
    const res = await api.get("/api/performance/export.xlsx?from=2026-10-01&to=2026-10-31", { token: w.adminC });
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.raw);
    const approvals = [];
    wb.getWorksheet("Time approvals").eachRow((r) => approvals.push(r.values.slice(1).map(String)));
    const rejected = approvals.find((r) => r[6] === "rejected");
    assert.equal(rejected[2], "Filing");
    assert.equal(rejected[7], "Man Ager");
    assert.equal(rejected[9], "Not this week");
  });

  test("the attendance reports take a From/To range", async () => {
    const res = await api.get("/api/reports/my?from=2026-10-01&to=2026-10-31&format=xlsx", { token: w.e1.token });
    assert.equal(res.status, 200);
    assert.equal((await api.get("/api/reports/my?from=2026-10-31&to=2026-10-01&format=xlsx", { token: w.e1.token })).status, 400);
    assert.equal((await api.get("/api/reports/team?from=2026-10-01&to=2026-10-31&format=xlsx", { token: w.manager.token })).status, 200);
  });
});
