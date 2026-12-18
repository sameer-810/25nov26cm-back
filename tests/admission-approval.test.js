// Admission approval: a pending application has no account and no Student User ID. Approving makes the
// student with the next ID; rejecting and deleting make nothing and use up no ID. Only the admin decides.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
let User;
let Admission;
let ActivityLog;
let course;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const status = async (promise) => (await promise).status;
const apply = (email) => ok(api.post("/api/admissions", { token: w.adminA, body: { firstName: "Asha", lastName: email.split("@")[0], email, education: "HSC", courseId: course._id } }), 201);
const review = (a, decision, token = w.adminA) => api.post(`/api/admissions/${a._id}/review`, { token, body: { decision } });
const nextNumber = async () => (await ok(api.get("/api/policy/org-settings", { token: w.adminA }))).memberCodeNext;
const numberOf = (code) => Number(code.match(/(\d+)$/)[1]);

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  User = require("../models/User");
  Admission = require("../models/Admission");
  ActivityLog = require("../models/ActivityLog");
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Approvals ${w.tag}` } }), 201);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

test("a new application is pending, with no account, username or Student User ID", async () => {
  const a = await apply(`pend${w.tag}@example.test`);
  assert.equal(a.status, "applied");
  assert.ok(!a.studentId);
  assert.equal(await User.countDocuments({ email: a.email }), 0);
});

test("rejected and deleted applications make no account and use up no Student User ID", async () => {
  const studentsBefore = await User.find({ organizationId: w.A.organization._id, role: "student" }).select("userId").sort({ _id: 1 }).lean();
  const next = await nextNumber();
  const rejected = await apply(`rej${w.tag}@example.test`);
  const deleted = await apply(`del${w.tag}@example.test`);
  const approved = await apply(`ok${w.tag}@example.test`);

  assert.equal((await ok(review(rejected, "rejected"))).status, "rejected");
  assert.equal(await status(review(rejected, "approved")), 409, "a rejected application can't be approved");
  assert.ok(await ActivityLog.exists({ action: "admission_rejected", userId: w.A.admin._id }));

  assert.equal(await status(api.del(`/api/admissions/${deleted._id}`, { token: w.teacher1.token })), 403);
  await ok(api.del(`/api/admissions/${deleted._id}`, { token: w.adminA }));
  assert.equal((await Admission.findById(deleted._id).lean()).isActive, false, "archived, not erased");
  assert.ok(await ActivityLog.exists({ action: "admission_deleted", userId: w.A.admin._id }), "who deleted it, and when (createdAt)");
  assert.equal(await status(review(deleted, "approved")), 404);
  assert.ok(!(await ok(api.get("/api/admissions", { token: w.adminA }))).admissions.some((x) => x._id === deleted._id));

  assert.equal(await User.countDocuments({ email: { $in: [rejected.email, deleted.email] } }), 0);
  assert.equal(await nextNumber(), next, "nothing was used up");

  const done = await ok(review(approved, "approved"), 201);
  assert.equal(numberOf(done.student.userId), next, "the very next number");
  assert.equal(done.admission.status, "enrolled");
  assert.equal(String(done.admission.studentId._id), String(done.student._id));
  const student = await User.findById(done.student._id).lean();
  assert.equal(student.isActive, true);
  assert.equal(student.userId, done.student.userId);
  assert.ok(done.student.username && done.tempPassword);
  assert.equal((await ok(api.get(`/api/admissions/${approved._id}`, { token: w.adminA }))).studentId.userId, done.student.userId);

  const studentsAfter = await User.find({ _id: { $in: studentsBefore.map((s) => s._id) } }).select("userId").sort({ _id: 1 }).lean();
  assert.deepEqual(studentsAfter, studentsBefore, "existing Student User IDs are unchanged");
});

test("an approved student's application can't be deleted, and the student stays", async () => {
  const a = await apply(`keep${w.tag}@example.test`);
  const { student } = await ok(review(a, "approved"), 201);
  assert.equal(await status(api.del(`/api/admissions/${a._id}`, { token: w.adminA })), 409);
  assert.equal((await User.findById(student._id).lean()).isActive, true);
  assert.equal(await status(review(a, "approved")), 200, "approving again returns the same student");
  assert.equal(await User.countDocuments({ email: a.email }), 1);
});

test("only the admin approves, rejects or deletes", async () => {
  const a = await apply(`staff${w.tag}@example.test`);
  for (const token of [w.teacher1.token, w.s1.token, w.adminB]) {
    assert.ok([403, 404].includes(await status(review(a, "approved", token))));
    assert.ok([403, 404].includes(await status(review(a, "rejected", token))));
    assert.ok([403, 404].includes(await status(api.del(`/api/admissions/${a._id}`, { token }))));
  }
  assert.equal((await Admission.findById(a._id).lean()).status, "applied");
});

test("an application approved before approval made the student still enrols once", async () => {
  const a = await apply(`legacy${w.tag}@example.test`);
  await Admission.updateOne({ _id: a._id }, { status: "approved" });
  assert.equal(await status(review(a, "approved")), 409, "it isn't pending any more");
  const results = await Promise.all([1, 2, 3].map(() => api.post(`/api/admissions/${a._id}/enrol`, { token: w.adminA })));
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(await User.countDocuments({ email: a.email }), 1);
});
