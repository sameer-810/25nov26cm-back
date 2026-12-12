const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

// Several roles on one account, internal sharing of lectures and MCQs (students excluded, MCQ
// assignment to students unchanged), MCQ versions and edit conflicts, who is out on a date, the
// employee import's update mode and the editable profile details.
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

test("one account holds several roles and acts in one at a time", async () => {
  const t1 = w.teacher1;
  assert.equal((await api.put(`/api/users/${t1.user._id}`, { token: t1.token, body: { extraRoles: ["org_admin"] } })).status, 403, "a teacher can't give roles");
  assert.equal((await api.put(`/api/users/${w.s1.user._id}`, { token: w.adminA, body: { extraRoles: ["teacher"] } })).status, 400, "students hold one role");
  assert.equal((await api.put(`/api/users/${t1.user._id}`, { token: w.adminA, body: { extraRoles: ["superadmin"] } })).status, 400);
  const saved = await ok(api.put(`/api/users/${t1.user._id}`, { token: w.adminA, body: { extraRoles: ["org_admin", "teacher"] } }));
  assert.deepEqual(saved.extraRoles, ["org_admin"], "the main role isn't repeated");

  const me = await ok(api.get("/api/auth/me", { token: t1.token }));
  assert.deepEqual(me.roles, ["teacher", "org_admin"]);
  assert.equal(me.activeRole, "teacher");
  assert.equal((await api.get("/api/leaves/summary", { token: t1.token })).status, 403, "as a teacher: no admin pages");
  const teacherList = await ok(api.get("/api/leaves/org", { token: t1.token }));
  assert.ok(teacherList.every((l) => l.userId?.role === "student" || String(l.userId?._id) === String(t1.user._id)), "as a teacher: only their own team's leave");

  assert.equal((await api.post("/api/auth/active-role", { token: t1.token, body: { role: "manager" } })).status, 400);
  const asAdmin = await ok(api.post("/api/auth/active-role", { token: t1.token, body: { role: "org_admin" } }));
  assert.equal(asAdmin.user.activeRole, "org_admin");
  assert.equal(asAdmin.user._id, t1.user._id, "same account");
  assert.equal((await api.get("/api/leaves/summary", { token: asAdmin.token })).status, 200, "as admin: admin pages");
  assert.equal((await ok(api.get("/api/auth/me", { token: asAdmin.token }))).permissions.members, true);

  // An admin who is also a teacher can be picked as a batch teacher.
  const both = await createUser(api, w.adminA, { username: `mt${w.tag}`, firstName: "Mana", lastName: "Teach", role: "manager" });
  await ok(api.put(`/api/users/${both.user._id}`, { token: w.adminA, body: { extraRoles: ["teacher"] } }));
  const teachers = await ok(api.get("/api/lectures/teachers", { token: w.adminA }));
  assert.ok(teachers.some((t) => t._id === both.user._id));

  // Taking the role away ends it at once, even for a token that names it.
  await ok(api.put(`/api/users/${t1.user._id}`, { token: w.adminA, body: { extraRoles: [] } }));
  assert.equal((await api.get("/api/leaves/summary", { token: asAdmin.token })).status, 403);
  assert.equal((await ok(api.get("/api/auth/me", { token: asAdmin.token }))).activeRole, "teacher");
  const logs = await ok(api.get("/api/activity-logs?limit=200", { token: w.adminA }));
  const list = Array.isArray(logs) ? logs : logs.logs || logs.items || [];
  assert.ok(list.some((l) => l.action === "roles_updated"), "role changes are audited");
});

test("a lecture is shared with colleagues, never students, and can be revoked", async () => {
  const course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "Share Course", duration: "1 month" } }), 201);
  const batch = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: w.teacher1.user._id, batchName: "SH 01", startDate: "2027-02-01", students: [w.s1.user._id],
  } }), 201);
  const lecture = await ok(api.post("/api/lectures", { token: w.teacher1.token, body: { batchId: batch._id, title: "Shared intro", date: "2027-02-02", startTime: "09:00", endTime: "10:00" } }), 201);

  const choices = await ok(api.get("/api/lectures/share-recipients", { token: w.teacher1.token }));
  assert.ok(choices.some((p) => p._id === w.teacher2.user._id));
  assert.ok(!choices.some((p) => p.role === "student"), "students aren't offered");
  const toStudent = await api.post(`/api/lectures/${lecture._id}/shares`, { token: w.teacher1.token, body: { recipientIds: [w.s1.user._id] } });
  assert.equal(toStudent.status, 400);
  assert.match(toStudent.body.message, /student/);
  assert.equal((await api.post(`/api/lectures/${lecture._id}/shares`, { token: w.teacher2.token, body: { recipientIds: [w.teacher1.user._id] } })).status, 404, "only who can see the lecture shares it");

  const shares = await ok(api.post(`/api/lectures/${lecture._id}/shares`, { token: w.teacher1.token, body: { recipientIds: [w.teacher2.user._id] } }), 201);
  assert.equal(shares.length, 1);
  const inbox = await ok(api.get("/api/shared", { token: w.teacher2.token }));
  assert.equal(inbox.lectures[0]._id, lecture._id);
  assert.equal((await ok(api.get(`/api/shared/lectures/${lecture._id}`, { token: w.teacher2.token }))).title, "Shared intro");
  assert.equal((await api.get("/api/shared", { token: w.s1.token })).status, 403);
  const notes = await ok(api.get("/api/notifications", { token: w.teacher2.token }));
  assert.ok((Array.isArray(notes) ? notes : notes.notifications || []).some((n) => n.type === "content_shared"));

  await ok(api.del(`/api/lectures/${lecture._id}/shares/${w.teacher2.user._id}`, { token: w.teacher1.token }));
  assert.equal((await api.get(`/api/shared/lectures/${lecture._id}`, { token: w.teacher2.token })).status, 404, "revoked");
});

test("MCQs: view and edit sharing, version conflicts, history, and assignment to students stays separate", async () => {
  const question = await ok(api.post("/api/mcq/questions", { token: w.teacher1.token, body: {
    subject: "Net", topic: "Ports", questionText: "Which port does HTTPS use?", options: ["80", "443", "21", "22"], correctAnswer: 1,
  } }), 201);
  const qid = question._id;
  assert.equal((await api.post(`/api/mcq/questions/${qid}/shares`, { token: w.teacher1.token, body: { recipientIds: [w.s1.user._id] } })).status, 400);
  await ok(api.post(`/api/mcq/questions/${qid}/shares`, { token: w.teacher1.token, body: { recipientIds: [w.teacher2.user._id], permission: "view" } }), 201);
  const bank = await ok(api.get("/api/mcq/questions", { token: w.teacher2.token }));
  assert.equal(bank.questions.find((q) => q._id === qid)?.access, "view", "shared questions appear in the bank, marked view only");
  assert.ok((await ok(api.get("/api/mcq/questions", { token: w.teacher1.token }))).questions.every((q) => q.access === "owner"));
  assert.equal((await api.patch(`/api/mcq/questions/${qid}`, { token: w.teacher2.token, body: { topic: "TLS" } })).status, 403, "view only");
  assert.equal((await api.del(`/api/mcq/questions/${qid}`, { token: w.teacher2.token })).status, 403);

  await ok(api.post(`/api/mcq/questions/${qid}/shares`, { token: w.teacher1.token, body: { recipientIds: [w.teacher2.user._id], permission: "edit" } }), 201);
  const edited = await ok(api.patch(`/api/mcq/questions/${qid}`, { token: w.teacher2.token, body: { topic: "TLS", version: 0 } }));
  assert.equal(edited.topic, "TLS");
  const stale = await api.patch(`/api/mcq/questions/${qid}`, { token: w.teacher1.token, body: { topic: "Old", version: 0 } });
  assert.equal(stale.status, 409, "a save based on an older version is refused");
  const history = await ok(api.get(`/api/mcq/questions/${qid}/history`, { token: w.teacher1.token }));
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].fields, ["topic"]);
  assert.equal(history[0].before.topic, "Ports");

  const mcqTest = await ok(api.post("/api/mcq/tests", { token: w.teacher1.token, body: { title: "Ports quiz", duration: 10 } }), 201);
  const tid = mcqTest._id;
  assert.equal((await api.post(`/api/mcq/tests/${tid}/share`, { token: w.teacher2.token, body: { recipientIds: [w.teacher1.user._id] } })).status, 403);
  assert.equal((await api.post(`/api/mcq/tests/${tid}/share`, { token: w.teacher1.token, body: { recipientIds: [w.s2.user._id] } })).status, 400);
  const shared = await ok(api.post(`/api/mcq/tests/${tid}/share`, { token: w.teacher1.token, body: { recipientIds: [w.teacher2.user._id], permission: "view" } }));
  assert.equal(shared[0].permission, "view");
  assert.equal((await ok(api.get(`/api/mcq/tests/${tid}`, { token: w.teacher2.token }))).myAccess, "view");
  assert.equal((await api.patch(`/api/mcq/tests/${tid}`, { token: w.teacher2.token, body: { title: "Mine now" } })).status, 403);
  await ok(api.post(`/api/mcq/tests/${tid}/share`, { token: w.teacher1.token, body: { recipientIds: [w.teacher2.user._id], permission: "edit" } }));
  await ok(api.patch(`/api/mcq/tests/${tid}`, { token: w.teacher2.token, body: { description: "Together", version: 0 } }));
  assert.equal((await api.patch(`/api/mcq/tests/${tid}`, { token: w.teacher1.token, body: { description: "Clash", version: 0 } })).status, 409);
  assert.equal((await ok(api.get(`/api/mcq/tests/${tid}/history`, { token: w.teacher1.token })))[0].fields[0], "description");
  const inbox = await ok(api.get("/api/shared", { token: w.teacher2.token }));
  assert.ok(inbox.mcqTests.some((t) => t._id === tid));
  assert.ok(inbox.mcqQuestions.some((q) => q._id === qid));

  // Students: no internal sharing, but an assigned test is theirs to take (the existing workflow).
  assert.equal((await api.get("/api/mcq/tests", { token: w.s1.token })).status, 403);
  const questions = [];
  for (let i = 0; i < 10; i += 1) {
    questions.push((await ok(api.post("/api/mcq/questions", { token: w.teacher1.token, body: { subject: "Net", topic: "Q", questionText: `Q${i} ${w.tag}`, options: ["a", "b"], correctAnswer: 0 } }), 201))._id);
  }
  await ok(api.post(`/api/mcq/tests/${tid}/questions`, { token: w.teacher1.token, body: { questionIds: questions } }), 201);
  await ok(api.post(`/api/mcq/tests/${tid}/assign`, { token: w.teacher1.token, body: { studentIds: [w.s1.user._id] } }), 201);
  const mine = await ok(api.get("/api/mcq/student/assignments", { token: w.s1.token }));
  assert.ok(JSON.stringify(mine).includes(tid));

  await ok(api.post(`/api/mcq/tests/${tid}/unshare`, { token: w.teacher1.token, body: { teacherId: w.teacher2.user._id } }));
  assert.equal((await api.get(`/api/mcq/tests/${tid}`, { token: w.teacher2.token })).status, 403, "revoked");
});

test("who is out: approved leave only, holidays, filters and attendance privacy", async () => {
  const date = "2027-03-10";
  const e1Leave = await ok(api.post("/api/leaves", { token: w.e1.token, body: { leaveType: "casual", startDate: date, endDate: "2027-03-11", reason: "Trip" } }), 201);
  await ok(api.put(`/api/leaves/${e1Leave._id}/approve`, { token: w.adminC, body: { status: "approved" } }));
  await ok(api.post("/api/leaves", { token: w.e2.token, body: { leaveType: "sick", startDate: date, endDate: date, reason: "Pending one" } }), 201);

  const all = await ok(api.get(`/api/leaves/team-status?date=${date}`, { token: w.adminC }));
  const status = (body, id) => body.people.find((p) => p._id === id)?.status;
  assert.equal(status(all, w.e1.user._id), "on_leave");
  assert.equal(all.people.find((p) => p._id === w.e1.user._id).leave.leaveType, "casual");
  assert.notEqual(status(all, w.e2.user._id), "on_leave", "a pending request is not an absence");
  assert.ok(!all.people.some((p) => p.role === "student"));

  const own = await ok(api.get(`/api/leaves/team-status?date=${date}`, { token: w.e2.token }));
  assert.deepEqual(own.people.map((p) => p._id), [w.e2.user._id], "visibility off: only yourself");
  await ok(api.patch("/api/organizations/my/leave-visibility", { token: w.adminC, body: { approvedLeaveVisible: true } }));
  const seen = await ok(api.get(`/api/leaves/team-status?date=${date}`, { token: w.e2.token }));
  assert.equal(status(seen, w.e1.user._id), "on_leave");
  assert.equal(status(seen, w.manager.user._id), "hidden", "colleagues' attendance stays private");
  const one = await ok(api.get(`/api/leaves/team-status?date=${date}&userId=${w.e1.user._id}`, { token: w.e2.token }));
  assert.equal(one.people.length, 1);

  const dept = await ok(api.post("/api/departments", { token: w.adminC, body: { departmentName: `Ops ${w.tag}` } }), 201);
  await ok(api.put(`/api/users/${w.e1.user._id}`, { token: w.adminC, body: { departmentId: dept._id } }));
  const byDept = await ok(api.get(`/api/leaves/team-status?date=${date}&departmentId=${dept._id}`, { token: w.adminC }));
  assert.deepEqual(byDept.people.map((p) => p._id), [w.e1.user._id]);
  const approved = await ok(api.get(`/api/leaves/approved?from=${date}&to=${date}&departmentId=${dept._id}`, { token: w.adminC }));
  assert.equal(approved.leaves.length, 1);
  const student = await ok(api.get(`/api/leaves/team-status?date=${date}`, { token: w.s1.token }));
  assert.deepEqual(student.people.map((p) => p._id), [w.s1.user._id], "a student sees only themselves");
});

test("employee import fills in existing profiles without blanking anything, and profiles are editable", async () => {
  await ok(api.put(`/api/users/${w.e2.user._id}`, { token: w.adminC, body: { phone: "9000000002", address: "Old street 1" } }));
  const rows = [
    { email: w.e2.user.email, phone: "", address: "", joiningDate: "2025-04-01", employmentType: "Full time", emergencyContactName: "Kin" },
    { userId: "NOPE-1", email: "nobody@example.test" },
    { email: w.e2.user.email, gender: "F" },
    { email: w.e1.user.email, joiningDate: "31/31/2025" },
    { firstName: "No", lastName: "Key" },
  ];
  const preview = await ok(api.post("/api/users/import", { token: w.adminC, body: { rows, mode: "update", dryRun: true } }));
  assert.equal(preview.valid, 1);
  assert.deepEqual(preview.changes[0].fields.sort(), ["emergencyContactName", "employmentType", "joiningDate"]);
  assert.equal(preview.unmatched.length, 1);
  assert.equal(preview.duplicates[0].row, 4);
  assert.deepEqual(preview.failed.map((f) => f.row), [5, 6]);
  assert.equal((await ok(api.get(`/api/members/${w.e2.user._id}/profile`, { token: w.adminC }))).member.joiningDate, "", "a preview saves nothing");

  const done = await ok(api.post("/api/users/import", { token: w.adminC, body: { rows, mode: "update" } }), 201);
  assert.equal(done.updated, 1);
  const { member, sections } = await ok(api.get(`/api/members/${w.e2.user._id}/profile`, { token: w.adminC }));
  assert.equal(member.joiningDate, "2025-04-01");
  assert.equal(member.employmentType, "full_time");
  assert.equal(member.phone, "9000000002", "a blank cell keeps the phone");
  assert.equal(member.address, "Old street 1", "a blank cell keeps the address");
  assert.ok(sections.leave, "the profile has a leave section");
  assert.equal((await api.post("/api/users/import", { token: w.manager.token, body: { rows, mode: "update" } })).status, 403);

  assert.equal((await api.put(`/api/users/${w.e2.user._id}`, { token: w.adminC, body: { dateOfBirth: "yesterday" } })).status, 400);
  await ok(api.put(`/api/users/${w.e2.user._id}`, { token: w.adminC, body: { dateOfBirth: "1995-06-15", address: "" } }));
  const after = (await ok(api.get(`/api/members/${w.e2.user._id}/profile`, { token: w.adminC }))).member;
  assert.equal(after.dateOfBirth, "1995-06-15");
  assert.equal(after.address, "", "the editor can clear a field on purpose");
  assert.equal((await api.put(`/api/users/${w.e2.user._id}`, { token: w.e1.token, body: { address: "x" } })).status, 403);
});
