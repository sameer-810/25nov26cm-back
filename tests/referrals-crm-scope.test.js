// CRM lead visibility (All Leads, per-person scope, claiming), Documents for admins and managers only,
// staff Admissions, and student referrals with their rewards.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let manager;
let arranger;
let staff;
let course;
let batch;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const status = async (promise) => (await promise).status;
const grant = (person, permissions) => ok(api.put(`/api/tool-access/permissions/${person.user._id}`, { token: w.adminA, body: { permissions } }));
const lead = (token, body = {}) => api.post("/api/enquiries", { token, body: { name: "Lead", phone: `9${Math.floor(Math.random() * 1e9)}`, allowDuplicate: true, ...body } });
const leadIds = async (token) => (await ok(api.get("/api/enquiries?limit=100", { token }))).enquiries.map((l) => l._id);
const notes = async (token) => (await ok(api.get("/api/notifications?limit=100", { token }))).notifications;
const refer = (token, body = {}) => api.post("/api/referrals", { token, body: { friendName: "Friend", friendPhone: `8${Math.floor(Math.random() * 1e9)}`, courseId: course._id, location: "Lahore", ...body } });

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  manager = await createUser(api, w.adminA, { username: `rmg${w.tag}`, firstName: "Zubair", lastName: "Mgr", role: "manager" });
  arranger = await createUser(api, w.adminA, { username: `rar${w.tag}`, firstName: "Cap", lastName: "Arranger", role: "employee" });
  staff = await createUser(api, w.adminA, { username: `rst${w.tag}`, firstName: "Office", lastName: "Staff", role: "employee" });
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Ref ${w.tag}` } }), 201);
  batch = await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: course._id, teacherId: w.teacher1.user._id, batchName: "Ref batch", startDate: "2027-01-05", endDate: "2027-04-05" } }), 201);
  await grant(arranger, { crm: true, crmAllLeads: true, referrals: true, referralsAll: true });
});

after(async () => {
  if (server) await server.stop();
});

describe("documents", () => {
  test("only admins and managers open document templates and generation", async () => {
    assert.equal(await status(api.get("/api/document-templates", { token: w.teacher1.token })), 403);
    assert.equal(await status(api.post("/api/documents/generate", { token: w.teacher1.token, body: {} })), 403);
    assert.equal(await status(api.get("/api/document-templates", { token: w.s1.token })), 403);
    assert.equal(await status(api.get("/api/document-templates", { token: manager.token })), 200);
  });
});

describe("CRM lead scope", () => {
  let unassigned;
  let mine;

  test("an Arranger (All Leads) sees every lead, a telecaller only their own", async () => {
    unassigned = await ok(lead(w.adminA, { name: "Nobody's" }), 201);
    mine = await ok(lead(w.adminA, { name: "Teacher's", assignedTo: w.teacher1.user._id }), 201);
    const seen = await leadIds(arranger.token);
    assert.ok(seen.includes(unassigned._id) && seen.includes(mine._id));
    const teacher = await leadIds(w.teacher1.token);
    assert.ok(teacher.includes(mine._id) && !teacher.includes(unassigned._id));
  });

  test("an Arranger assigns leads to anyone; a manager narrowed to assigned leads sees only those", async () => {
    const given = await ok(lead(arranger.token, { name: "For Zubair", assignedTo: manager.user._id }), 201);
    assert.equal(String(given.assignedTo), manager.user._id);
    assert.ok((await leadIds(manager.token)).includes(unassigned._id), "academy manager default: every lead");
    await ok(api.put(`/api/users/${manager.user._id}`, { token: w.adminA, body: { crmScope: "assigned" } }));
    const seen = await leadIds(manager.token);
    assert.ok(seen.includes(given._id) && !seen.includes(unassigned._id) && !seen.includes(mine._id));
    assert.equal(await status(api.get(`/api/enquiries/${mine._id}`, { token: manager.token })), 404, "the API refuses it too");
  });

  test("only an admin sets lead scope, never on themselves, and the change is logged", async () => {
    assert.equal(await status(api.put(`/api/users/${staff.user._id}`, { token: manager.token, body: { crmScope: "all" } })), 403);
    assert.equal(await status(api.put(`/api/users/${staff.user._id}`, { token: w.adminA, body: { crmScope: "everything" } })), 400);
    const logs = await ok(api.get("/api/activity-logs?limit=100", { token: w.adminA }));
    const list = logs.logs || logs.data || logs;
    assert.ok(list.some((l) => /crmScope=assigned/.test(l.details)));
  });

  test("a new enquiry notifies managers and Arrangers, who can claim it once", async () => {
    const fresh = await ok(lead(w.adminA, { name: "Walk-in" }), 201);
    assert.ok((await notes(arranger.token)).some((n) => n.title === "New enquiry" && String(n.relatedId) === fresh._id));
    const claimed = await ok(api.post(`/api/enquiries/${fresh._id}/claim`, { token: arranger.token }));
    assert.equal(String(claimed.assignedTo._id || claimed.assignedTo), arranger.user._id);
    assert.equal(await status(api.post(`/api/enquiries/${fresh._id}/claim`, { token: w.adminA })), 409);
  });
});

describe("staff admissions", () => {
  test("staff with Admissions use it; approving and enrolling stay with the admin; students never", async () => {
    assert.equal(await status(api.get("/api/admissions", { token: staff.token })), 403);
    await grant(staff, { admissions: true });
    assert.equal(await status(api.get("/api/admissions", { token: staff.token })), 200);
    const app = await ok(api.post("/api/admissions", { token: staff.token, body: { firstName: "New", lastName: "Kid", email: `kid${w.tag}@example.com`, education: "FSc", courseId: course._id, batchId: batch._id } }), 201);
    assert.equal(await status(api.post(`/api/admissions/${app._id}/review`, { token: staff.token, body: { decision: "approved" } })), 403);
    assert.equal(await status(api.get("/api/admissions", { token: w.s1.token })), 403);
  });
});

describe("referrals", () => {
  let ref;
  let s2ref;

  test("a student refers a friend: unique code, a CRM lead, staff notified; sees only their own", async () => {
    ref = await ok(refer(w.s1.token, { friendName: "Ali Friend" }), 201);
    assert.match(ref.referralCode, /^REF-\d{5}$/);
    assert.equal(ref.status, "submitted");
    s2ref = await ok(refer(w.s2.token, { friendName: "Other Friend" }), 201);
    assert.notEqual(s2ref.referralCode, ref.referralCode);
    const mine = await ok(api.get("/api/referrals/mine", { token: w.s1.token }));
    assert.deepEqual(mine.referrals.map((r) => r._id), [ref._id]);
    assert.ok((await notes(arranger.token)).some((n) => n.title === "New student referral"));
    const leads = (await ok(api.get("/api/enquiries?source=referral&limit=100", { token: w.adminA }))).enquiries;
    assert.ok(leads.some((l) => l.name === "Ali Friend"));
  });

  test("students can't use the staff side, see another's history, or create referrals for others", async () => {
    assert.equal(await status(api.get("/api/referrals", { token: w.s1.token })), 403);
    assert.equal(await status(api.get(`/api/referrals/${s2ref._id}`, { token: w.s1.token })), 403);
    assert.equal(await status(api.get(`/api/referrals/history/${w.s2.user._id}`, { token: w.s1.token })), 403);
    assert.equal(await status(refer(w.teacher1.token)), 403, "Refer a Friend is for students");
  });

  test("staff see assigned referrals; All Referrals sees and assigns every one", async () => {
    assert.equal(await status(api.get("/api/referrals", { token: staff.token })), 403);
    await grant(staff, { referrals: true });
    assert.equal((await ok(api.get("/api/referrals", { token: staff.token }))).total, 0);
    assert.equal(await status(api.put(`/api/referrals/${ref._id}`, { token: staff.token, body: { assignedTo: staff.user._id } })), 404);
    await ok(api.put(`/api/referrals/${ref._id}`, { token: arranger.token, body: { assignedTo: staff.user._id } }));
    const listed = await ok(api.get("/api/referrals", { token: staff.token }));
    assert.deepEqual(listed.referrals.map((r) => r._id), [ref._id]);
    assert.equal(await status(api.put(`/api/referrals/${ref._id}`, { token: staff.token, body: { assignedTo: arranger.user._id } })), 403);
    await ok(api.put(`/api/referrals/${ref._id}`, { token: staff.token, body: { status: "contacted", note: "Called, internal remark" } }));
    const seen = (await ok(api.get("/api/referrals/mine", { token: w.s1.token }))).referrals[0];
    assert.equal(seen.status, "contacted");
    assert.ok(!JSON.stringify(seen).includes("internal remark"), "staff notes stay internal");
    assert.ok((await notes(w.s1.token)).some((n) => n.title === "Your referral was updated"));
  });

  test("admission links the new student and keeps the referrer; rewards need approval by someone else", async () => {
    assert.equal(await status(api.put(`/api/referrals/${ref._id}`, { token: staff.token, body: { status: "admitted" } })), 400);
    assert.equal(await status(api.post(`/api/referrals/${ref._id}/admit`, { token: staff.token, body: { studentId: w.s1.user._id } })), 400, "not their own referral");
    const admitted = await ok(api.post(`/api/referrals/${ref._id}/admit`, { token: staff.token, body: { studentId: w.s2.user._id } }));
    assert.equal(admitted.status, "admitted");
    assert.equal(admitted.referrerId._id, w.s1.user._id);
    const dup = await ok(refer(w.s1.token, { friendName: "Same person" }), 201);
    assert.equal(await status(api.post(`/api/referrals/${dup._id}/admit`, { token: w.adminA, body: { studentId: w.s2.user._id } })), 409, "one referral per new student");

    await grant(staff, { referralRewards: true, rewardApprove: true });
    const reward = await ok(api.post(`/api/referrals/${ref._id}/rewards`, { token: staff.token, body: { type: "fee_concession", amount: 2000, description: "Concession" } }), 201);
    assert.equal(reward.status, "pending");
    assert.equal(await status(api.post(`/api/referrals/rewards/${reward._id}/decision`, { token: staff.token, body: { status: "approved" } })), 403, "not their own");
    assert.equal(await status(api.post(`/api/referrals/rewards/${reward._id}/decision`, { token: w.s1.token, body: { status: "approved" } })), 403);
    const approved = await ok(api.post(`/api/referrals/rewards/${reward._id}/decision`, { token: w.adminA, body: { status: "approved", remarks: "OK" } }));
    assert.equal(approved.status, "approved");
    assert.equal(approved.history.length, 2);
    assert.ok((await notes(w.s1.token)).some((n) => n.title === "Your referral reward was approved"));

    const history = await ok(api.get(`/api/referrals/history/${w.s1.user._id}`, { token: w.s1.token }));
    assert.equal(history.summary.successful, 1);
    assert.equal(history.summary.total, 2);
    assert.equal(history.summary.concessionAmount, 2000);
    assert.equal(history.referrals.find((r) => r._id === ref._id).newStudent, `${w.s2.user.firstName} ${w.s2.user.lastName}`.trim());
    assert.equal((await ok(api.get(`/api/referrals/history/${w.s1.user._id}`, { token: staff.token }))).summary.total, 2);
  });

  test("enrolling the referral's lead through Admissions marks it admitted", async () => {
    const third = await ok(refer(w.s1.token, { friendName: "Enrol Me" }), 201);
    const detail = await ok(api.get(`/api/referrals/${third._id}`, { token: w.adminA }));
    const app = await ok(api.post("/api/admissions", { token: w.adminA, body: { enquiryId: detail.enquiryId, firstName: "Enrol", lastName: "Me", email: `enrol${w.tag}@example.com`, education: "FSc", courseId: course._id, batchId: batch._id } }), 201);
    await ok(api.post(`/api/admissions/${app._id}/review`, { token: w.adminA, body: { decision: "approved" } }));
    const enrolled = await ok(api.post(`/api/admissions/${app._id}/enrol`, { token: w.adminA }), 201);
    const after = await ok(api.get(`/api/referrals/${third._id}`, { token: w.adminA }));
    assert.equal(after.status, "admitted");
    assert.equal(after.newStudentId._id, enrolled.student._id);
    assert.equal(after.referrerId._id, w.s1.user._id);
  });

  test("referral and reward changes are in the audit log", async () => {
    const logs = await ok(api.get("/api/activity-logs?limit=200", { token: w.adminA }));
    const actions = new Set((logs.logs || logs.data || logs).map((l) => l.action));
    for (const action of ["referral_created", "referral_updated", "referral_admitted", "reward_created", "reward_decision", "lead_assigned"]) assert.ok(actions.has(action), action);
  });
});
