const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");
const { daysInYear, balanceFor } = require("../utils/leaveBalance");

// Approved Leave Visibility, yearly leave policies and balances. Company C: adminC, manager, e1, e2.
let server;
let api;
let w;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const request = (token, startDate, endDate, extra = {}) => api.post("/api/leaves", { token, body: { leaveType: "casual", startDate, endDate, reason: "Family wedding, private", ...extra } });
const decide = (id, status) => ok(api.put(`/api/leaves/${id}/approve`, { token: w.adminC, body: { status } }));
const balance = async (token, year, type = "casual") => {
  const b = await ok(api.get(`/api/leaves/balance?year=${year}`, { token }));
  return b.byType.find((t) => t.leaveType === type) || { allowance: 0, taken: 0, pending: 0, remaining: null };
};
const policy = (body) => api.post("/api/leave-policy", { token: w.adminC, body: { leaveType: "casual", ...body } });

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

describe("Leave days by year", () => {
  test("a leave over New Year is split, a half day is half, and other years count nothing", () => {
    assert.equal(daysInYear({ startDate: "2028-12-30", endDate: "2029-01-02" }, 2028), 2);
    assert.equal(daysInYear({ startDate: "2028-12-30", endDate: "2029-01-02" }, 2029), 2);
    assert.equal(daysInYear({ startDate: "2029-03-01", endDate: "2029-03-01", isHalfDay: true }, 2029), 0.5);
    assert.equal(daysInYear({ startDate: "2029-03-01", endDate: "2029-03-03" }, 2030), 0);
  });

  test("rejected and cancelled leave never count; approved counts once however often it is read", () => {
    const leaves = ["approved", "rejected", "cancelled", "pending"].map((status) => ({ userId: "u1", leaveType: "casual", startDate: "2029-01-10", endDate: "2029-01-11", status }));
    const policies = [{ leaveType: "casual", yearlyLimit: 10, year: null, userIds: [], isActive: true }];
    const b = balanceFor(policies, leaves, "u1", 2029);
    assert.deepEqual([b.taken, b.pending, b.remaining], [2, 2, 8]);
    assert.deepEqual(balanceFor(policies, leaves, "u1", 2029), b);
  });
});

describe("Yearly policy and balance", () => {
  test("only an admin sets policies, and one type, year and set of people has one policy", async () => {
    await ok(policy({ yearlyLimit: 5, year: 2027 }), 201);
    assert.equal((await api.post("/api/leave-policy", { token: w.e1.token, body: { leaveType: "sick", yearlyLimit: 5 } })).status, 403);
    assert.equal((await policy({ yearlyLimit: 9, year: 2027 })).status, 409);
    assert.equal((await policy({ yearlyLimit: 9, year: 2027, userIds: [w.s1.user._id] })).status, 400, "someone from another organization can't be named");
  });

  test("pending holds allowance apart, approval takes it once, rejection gives it back", async () => {
    const first = await ok(request(w.e1.token, "2027-03-01", "2027-03-02"), 201);
    assert.deepEqual(await balance(w.e1.token, 2027).then((b) => [b.allowance, b.taken, b.pending, b.remaining]), [5, 0, 2, 5]);
    await decide(first._id, "approved");
    assert.deepEqual(await balance(w.e1.token, 2027).then((b) => [b.taken, b.pending, b.remaining]), [2, 0, 3]);
    assert.equal((await request(w.e1.token, "2027-04-01", "2027-04-04")).status, 400, "2 taken + 4 asked is over 5");
    const second = await ok(request(w.e1.token, "2027-04-01", "2027-04-03"), 201);
    await decide(second._id, "rejected");
    assert.deepEqual(await balance(w.e1.token, 2027).then((b) => [b.taken, b.pending, b.remaining]), [2, 0, 3]);
  });

  test("cancelling approved leave gives the days back once; a second cancel is refused", async () => {
    const leave = await ok(request(w.e1.token, "2027-05-10", "2027-05-10"), 201);
    await decide(leave._id, "approved");
    assert.equal((await balance(w.e1.token, 2027)).taken, 3);
    await ok(api.put(`/api/leaves/${leave._id}/cancel`, { token: w.e1.token }));
    assert.equal((await balance(w.e1.token, 2027)).taken, 2);
    assert.equal((await api.put(`/api/leaves/${leave._id}/cancel`, { token: w.e1.token })).status, 409);
    assert.equal((await api.put(`/api/leaves/${leave._id}/cancel`, { token: w.e2.token })).status, 404, "nobody cancels someone else's");
  });

  test("an admin revokes approved leave, and edits are counted at their new length", async () => {
    const leave = await ok(request(w.e1.token, "2027-06-01", "2027-06-01"), 201);
    await decide(leave._id, "approved");
    await ok(api.put(`/api/leaves/${leave._id}`, { token: w.adminC, body: { leaveType: "casual", startDate: "2027-06-01", endDate: "2027-06-02", reason: "x" } }));
    assert.equal((await balance(w.e1.token, 2027)).taken, 4);
    await ok(api.put(`/api/leaves/${leave._id}/cancel`, { token: w.adminC }));
    assert.equal((await balance(w.e1.token, 2027)).taken, 2);
  });

  test("a policy for chosen people wins over the everyone policy, and only applies to them", async () => {
    await ok(policy({ yearlyLimit: 12, year: 2027, userIds: [w.e2.user._id] }), 201);
    assert.equal((await balance(w.e2.token, 2027)).allowance, 12);
    assert.equal((await balance(w.e1.token, 2027)).allowance, 5);
    const seen = await ok(api.get("/api/leave-policy", { token: w.e1.token }));
    assert.equal(seen.some((p) => p.yearlyLimit === 12), false, "e1 doesn't see e2's own policy");
  });

  test("a new year starts afresh, with last year's unused days carried when the policy allows", async () => {
    await ok(policy({ yearlyLimit: 4, year: 2028, carryForward: true }), 201);
    await ok(policy({ yearlyLimit: 5, year: 2029 }), 201);
    const leave = await ok(request(w.e2.token, "2028-03-01", "2028-03-01"), 201);
    await decide(leave._id, "approved");
    const b = await balance(w.e2.token, 2029);
    assert.deepEqual([b.allowance, b.carried, b.taken, b.remaining], [5, 3, 0, 8]);
    assert.equal((await balance(w.e2.token, 2028)).taken, 1, "last year's record is untouched");
  });

  test("the summary is for admins and managers; employees can't read it or another's balance", async () => {
    const s = await ok(api.get("/api/leaves/summary?year=2027", { token: w.adminC }));
    assert.equal(s.approvedDays, 2);
    assert.equal(s.people.find((p) => String(p.user._id) === String(w.e1.user._id)).remaining, 3);
    assert.equal(s.byType.casual.approved, 2);
    await ok(api.get("/api/leaves/summary?year=2027", { token: w.manager.token }));
    assert.equal((await api.get("/api/leaves/summary", { token: w.e1.token })).status, 403);
    assert.equal((await api.get(`/api/leaves/balance?userId=${w.e2.user._id}`, { token: w.e1.token })).status, 403);
    const other = await ok(api.get("/api/leaves/summary?year=2027", { token: w.adminA }));
    assert.equal(other.approvedDays, 0, "another organization's admin sees none of it");
  });
});

describe("Approved Leave Visibility", () => {
  test("off: people see only their own approved leave; the admin sees everyone's", async () => {
    const range = "?from=2027-01-01&to=2027-12-31";
    const mine = await ok(api.get(`/api/leaves/approved${range}`, { token: w.e2.token }));
    assert.equal(mine.visible, false);
    assert.equal(mine.leaves.length, 0);
    const all = await ok(api.get(`/api/leaves/approved${range}`, { token: w.adminC }));
    assert.ok(all.leaves.some((l) => String(l.userId._id) === String(w.e1.user._id)));
  });

  test("only the admin switches it; on, everyone sees who is away, without the reason", async () => {
    assert.equal((await api.patch("/api/organizations/my/leave-visibility", { token: w.manager.token, body: { approvedLeaveVisible: true } })).status, 403);
    assert.equal((await api.patch("/api/organizations/my/leave-visibility", { token: w.adminC, body: { approvedLeaveVisible: "yes" } })).status, 400);
    await ok(api.patch("/api/organizations/my/leave-visibility", { token: w.adminC, body: { approvedLeaveVisible: true } }));
    assert.equal((await ok(api.get("/api/organizations/my", { token: w.e2.token }))).approvedLeaveVisible, true);
    const seen = await ok(api.get("/api/leaves/approved?from=2027-01-01&to=2027-12-31", { token: w.e2.token }));
    const e1Leave = seen.leaves.find((l) => String(l.userId._id) === String(w.e1.user._id));
    assert.ok(e1Leave);
    assert.deepEqual(Object.keys(e1Leave.userId).sort(), ["_id", "firstName", "lastName", "photoUrl"]);
    for (const hidden of ["reason", "reviewNote", "reviewedBy"]) assert.equal(e1Leave[hidden], undefined);
    assert.equal(seen.leaves.every((l) => l.status === "approved"), true, "pending and rejected stay private");
  });

  test("other organizations see none of it, and switching off hides it again", async () => {
    const outsider = await ok(api.get("/api/leaves/approved?from=2027-01-01&to=2027-12-31", { token: w.adminA }));
    assert.equal(outsider.leaves.length, 0);
    await ok(api.patch("/api/organizations/my/leave-visibility", { token: w.adminC, body: { approvedLeaveVisible: false } }));
    assert.equal((await ok(api.get("/api/leaves/approved?from=2027-01-01&to=2027-12-31", { token: w.e2.token }))).leaves.length, 0);
  });
});
