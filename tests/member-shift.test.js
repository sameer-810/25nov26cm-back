// A member's own shift timings (Members form) and how attendance applies them: late marking at
// check-in, auto-absent and auto-approval. Empty timings follow the member's attendance session.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let jobs;
let Attendance;
const today = new Date().toISOString().slice(0, 10);

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const policyOf = async (token) => (await ok(api.get("/api/policy", { token })))[0];
const setPolicy = async (token, body) => ok(api.put(`/api/policy/${(await policyOf(token))._id}`, { token, body }));
const person = (username, role, shift) => createUser(api, w.adminA, { username: `${username}${w.tag}`, firstName: "Shift", lastName: username, role, ...(shift ? { shift } : {}) });
const statusToday = async (user) => (await Attendance.findOne({ userId: user.user._id, date: today }).lean())?.status;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  Attendance = require("../models/Attendance");
  jobs = require("../jobs/automations");
  // The session's own rules never fire during the test day: only a member's own timings can.
  await setPolicy(w.adminA, { startTime: "00:00", endTime: "23:59", lateThreshold: "23:59", attendanceCutoffTime: "23:59", autoApprovalTime: "23:59", autoAbsentEnabled: true });
  for (const token of [w.adminB, w.adminC]) await setPolicy(token, { autoAbsentEnabled: false, autoApprovalTime: "23:59", attendanceCutoffTime: "23:59" });
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("saving a member's shift", () => {
  test("is checked, stored, and changed on edit", async () => {
    const bad = (shift) => api.post("/api/users", { token: w.adminA, body: { username: `bad${w.tag}${Math.random().toString(36).slice(2, 6)}`, email: `bad${Math.random().toString(36).slice(2, 8)}@example.test`, firstName: "Bad", lastName: "Shift", role: "employee", shift } });
    assert.equal((await bad({ startTime: "9am" })).status, 400);
    assert.equal((await bad({ startTime: "18:00", endTime: "09:00" })).status, 400);
    assert.equal((await bad({ attendanceCutoffTime: "10:00", autoAbsentTime: "09:30" })).status, 400);
    assert.equal((await bad({ kind: "night" })).status, 400);

    const shift = { kind: "morning", startTime: "09:00", endTime: "17:00", lateThreshold: "09:15", attendanceCutoffTime: "10:00", autoApprovalTime: "17:00", autoAbsentTime: "10:30" };
    const member = await person("shifty", "employee", shift);
    const saved = await ok(api.get(`/api/users/${member.user._id}`, { token: w.adminA }));
    assert.deepEqual(saved.shift, shift);
    const edited = await ok(api.put(`/api/users/${member.user._id}`, { token: w.adminA, body: { shift: { ...shift, kind: "evening", startTime: "14:00", endTime: "22:00" } } }));
    assert.equal(edited.shift.kind, "evening");
    assert.equal(edited.shift.startTime, "14:00");
    // Another organization's admin can't touch it.
    assert.ok([403, 404].includes((await api.put(`/api/users/${member.user._id}`, { token: w.adminB, body: { shift: null } })).status));
  });

  test("existing members have no shift of their own and keep following their session", async () => {
    const saved = await ok(api.get(`/api/users/${w.e1.user._id}`, { token: w.adminC }));
    assert.equal(saved.shift?.startTime || "", "");
  });
});

describe("attendance with a member's own timings", () => {
  test("late marking uses the member's late time, else the session's", async () => {
    const early = await person("lateone", "teacher", { lateThreshold: "00:00" });
    const normal = await person("ontime", "teacher");
    await ok(api.post("/api/attendance/mark", { token: early.token, body: {} }), 201);
    await ok(api.post("/api/attendance/mark", { token: normal.token, body: {} }), 201);
    assert.equal(await statusToday(early), "late");
    assert.equal(await statusToday(normal), "present");
  });

  test("auto-absent runs at the member's own time; others wait for the session's cut-off", async () => {
    const own = await person("absentown", "employee", { attendanceCutoffTime: "00:00" });
    const viaCutoff = await person("absentcut", "employee", { attendanceCutoffTime: "00:00", autoAbsentTime: "00:00" });
    const plain = await person("absentplain", "employee");
    await jobs.runAutoAbsent();
    assert.equal(await statusToday(own), "absent");
    assert.equal(await statusToday(viaCutoff), "absent");
    assert.equal(await statusToday(plain), undefined);
  });

  test("auto-approval runs at the member's own time; others stay pending", async () => {
    const own = await person("approveown", "employee", { autoApprovalTime: "00:00" });
    const plain = await person("approveplain", "employee");
    await ok(api.post("/api/attendance/mark", { token: own.token, body: {} }), 201);
    await ok(api.post("/api/attendance/mark", { token: plain.token, body: {} }), 201);
    assert.equal(await statusToday(own), "pending");
    await jobs.runAutoApprove();
    assert.equal(await statusToday(own), "present");
    assert.equal(await statusToday(plain), "pending");
  });
});
