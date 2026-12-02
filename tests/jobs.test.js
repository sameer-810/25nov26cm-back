const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let jobs;
let Attendance;
let AttendanceHistory;
const today = new Date().toISOString().slice(0, 10);

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  // The job code uses the default mongoose connection; point it at the test database.
  await mongoose.connect(server.uri);
  Attendance = require("../models/Attendance");
  AttendanceHistory = require("../models/AttendanceHistory");
  jobs = require("../jobs/automations");

  // The jobs act on every organization in the database, so the organizations a
  // test is not about start with automation off and are switched on explicitly.
  for (const token of [w.adminB, w.adminC]) {
    await configurePolicy(token, { autoAbsentEnabled: false, autoApprovalTime: "23:59", attendanceCutoffTime: "23:59" });
  }
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

async function configurePolicy(token, fields) {
  const list = await api.get("/api/policy", { token });
  const res = await api.put(`/api/policy/${list.body[0]._id}`, { token, body: fields });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

describe("automation jobs", () => {
  test("auto-absent marks members with no record, skips approved leave, and is idempotent", async () => {
    await configurePolicy(w.adminA, {
      startTime: "00:00", endTime: "23:59", lateThreshold: "23:59", attendanceCutoffTime: "00:00", autoApprovalTime: "23:59", autoAbsentEnabled: true,
    });

    const leave = await api.post("/api/leaves", {
      token: w.s1.token, body: { leaveType: "sick", startDate: today, endDate: today, reason: "Unwell" },
    });
    assert.equal(leave.status, 201, JSON.stringify(leave.body));
    const approved = await api.put(`/api/leaves/${leave.body._id}/approve`, { token: w.teacher1.token, body: { status: "approved" } });
    assert.equal(approved.status, 200);

    await jobs.runAutoAbsent();

    const forS2 = await Attendance.find({ userId: w.s2.user._id, date: today });
    assert.equal(forS2.length, 1);
    assert.equal(forS2[0].status, "absent");
    const history = await AttendanceHistory.find({ attendanceId: forS2[0]._id });
    assert.equal(history.length, 1);
    assert.match(history[0].reason, /Auto-absent/);

    const forS1 = await Attendance.find({ userId: w.s1.user._id, date: today });
    assert.equal(forS1.length, 0, "a member on approved leave is not marked absent");
    const forTeacher = await Attendance.find({ userId: w.teacher1.user._id, date: today });
    assert.equal(forTeacher.length, 0, "staff are never auto-marked");

    const before = await Attendance.countDocuments({ organizationId: w.A.organization._id, date: today });
    await jobs.runAutoAbsent();
    const after = await Attendance.countDocuments({ organizationId: w.A.organization._id, date: today });
    assert.equal(after, before, "a second run creates nothing");
  });

  test("a member who already checked in is not marked absent", async () => {
    // s2 was auto-marked absent above; a different student checks in first.
    const s3 = await createUser(api, w.adminA, { username: `s3${w.tag}`, firstName: "Stu", lastName: "Three", role: "student" });
    const mark = await api.post("/api/attendance/mark", { token: s3.token, body: {} });
    assert.equal(mark.status, 201, JSON.stringify(mark.body));
    await jobs.runAutoAbsent();
    const records = await Attendance.find({ userId: s3.user._id, date: today });
    assert.equal(records.length, 1);
    assert.notEqual(records[0].status, "absent");
  });

  test("auto-absent does nothing while attendance is disabled for the organization", async () => {
    await configurePolicy(w.adminC, { startTime: "00:00", endTime: "23:59", attendanceCutoffTime: "00:00", autoAbsentEnabled: true });
    const off = await api.put("/api/policy/org-settings", { token: w.adminC, body: { attendancePolicyEnabled: false } });
    assert.equal(off.status, 200);
    await jobs.runAutoAbsent();
    const count = await Attendance.countDocuments({ organizationId: w.C.organization._id, date: today });
    assert.equal(count, 0);

    const blocked = await api.post("/api/attendance/mark", { token: w.e1.token, body: {} });
    assert.equal(blocked.status, 403);

    await api.put("/api/policy/org-settings", { token: w.adminC, body: { attendancePolicyEnabled: true } });
    await jobs.runAutoAbsent();
    const afterEnable = await Attendance.countDocuments({ organizationId: w.C.organization._id, date: today, status: "absent" });
    assert.equal(afterEnable, 2, "both employees are marked once enabled again");
  });

  test("auto-approve turns pending check-ins into present exactly once", async () => {
    const set = await api.put("/api/organizations/my/location", { token: w.adminB, body: { isManualAttendanceApproval: true } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    await configurePolicy(w.adminB, { startTime: "00:00", endTime: "23:59", lateThreshold: "23:59", attendanceCutoffTime: "23:59", autoApprovalTime: "00:00", autoAbsentEnabled: false });

    const mark = await api.post("/api/attendance/mark", { token: w.studentB.token, body: {} });
    assert.equal(mark.status, 201, JSON.stringify(mark.body));
    assert.equal(mark.body.status, "pending");

    // A Member account's request is left for the admin.
    const m = await createUser(api, w.adminB, { username: `jm${w.tag}`, firstName: "Mem", lastName: "Job", role: "member" }, { tools: false });
    const grant = await api.put(`/api/tool-access/permissions/${m.user._id}`, { token: w.adminB, body: { permissions: { attendance: true } } });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    const memberMark = await api.post("/api/attendance/mark", { token: m.token, body: {} });
    assert.equal(memberMark.body.status, "pending", JSON.stringify(memberMark.body));

    await jobs.runAutoApprove();
    const record = await Attendance.findById(mark.body._id);
    assert.equal(record.status, "present");
    assert.equal((await Attendance.findById(memberMark.body._id)).status, "pending", "only the admin approves a member");
    const first = await AttendanceHistory.countDocuments({ attendanceId: record._id });
    assert.equal(first, 1);

    await jobs.runAutoApprove();
    assert.equal(await AttendanceHistory.countDocuments({ attendanceId: record._id }), 1);
  });
});
