const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser, login } = require("./helpers");
const { invoiceStatus, statusFilter, formatMinor } = require("../utils/academy/fees");
const { matchRecords, readRecords } = require("../utils/assistant/records");
const { resolveAction, resolvePage, catalog } = require("../utils/assistant/actions");

let server;
let api;
let w;
let manager;
let courseA;
let batchA;
let batchA2;
let courseB;
let batchB;
let User;
let Notification;

const today = new Date().toISOString().slice(0, 10);
const FUTURE = "2099-06-01";

async function ok(promise, status = 200) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
}

const status = async (promise) => (await promise).status;
const post = (route, token, body) => api.post(route, { token, body });
const put = (route, token, body) => api.put(route, { token, body });
const get = (route, token) => api.get(route, { token });

const makeCourse = (token, title) => ok(post("/api/courses", token, { title }), 201);
const makeBatch = (token, courseId, teacherId, batchName, students = []) => ok(post("/api/batches", token, {
  courseId, teacherId, batchName, startDate: "2026-01-01", endDate: "2099-12-31", students,
}), 201);

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  User = require("../models/User");
  Notification = require("../models/Notification");
  manager = await createUser(api, w.adminA, { username: `mgra${w.tag}`, firstName: "Mana", lastName: "Ger", role: "manager" });
  courseA = await makeCourse(w.adminA, "Physics");
  batchA = await makeBatch(w.adminA, courseA._id, w.teacher1.user._id, "Physics Morning", [w.s1.user._id]);
  batchA2 = await makeBatch(w.adminA, courseA._id, w.teacher2.user._id, "Physics Evening", [w.s2.user._id]);
  courseB = await makeCourse(w.adminB, "Biology");
  const teacherB = await createUser(api, w.adminB, { username: `tb${w.tag}`, firstName: "Tea", lastName: "Bee", role: "teacher" });
  batchB = await makeBatch(w.adminB, courseB._id, teacherB.user._id, "Biology Batch", [w.studentB.user._id]);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("who can reach each module", () => {
  const ROUTES = ["/api/enquiries", "/api/admissions", "/api/fees/invoices", "/api/lectures"];
  // Leads are a CRM module open to every organization type; the rest are academy-only.
  const ACADEMY_ROUTES = ROUTES.slice(1);

  test("company organizations are refused on every academy module", async () => {
    for (const route of ACADEMY_ROUTES) {
      assert.equal(await status(get(route, w.adminC)), 403, route);
      assert.equal(await status(get(route, w.e1.token)), 403, route);
    }
  });

  test("a superadmin without an organization is refused, and no token gets 401", async () => {
    for (const route of ROUTES) {
      assert.equal(await status(get(route, w.superToken)), 403, route);
      assert.equal(await status(get(route)), 401, route);
    }
  });

  test("turning a feature off closes only that module, and it reopens", async () => {
    const flags = { crm: "/api/enquiries", admissions: "/api/admissions", fees: "/api/fees/invoices", lectures: "/api/lectures" };
    for (const [flag, route] of Object.entries(flags)) {
      await ok(api.patch("/api/organizations/my/features", { token: w.adminB, body: { features: { [flag]: false } } }));
      assert.equal(await status(get(route, w.adminB)), 403, route);
      for (const other of Object.values(flags).filter((r) => r !== route)) assert.equal(await status(get(other, w.adminB)), 200, other);
      await ok(api.patch("/api/organizations/my/features", { token: w.adminB, body: { features: { [flag]: true } } }));
      assert.equal(await status(get(route, w.adminB)), 200, route);
    }
  });

  test("role limits per module", async () => {
    assert.equal(await status(get("/api/enquiries", w.s1.token)), 403);
    assert.equal(await status(get("/api/admissions", w.s1.token)), 403);
    assert.equal(await status(get("/api/admissions", w.teacher1.token)), 403);
    assert.equal(await status(get("/api/fees/invoices", w.teacher1.token)), 403);
    assert.equal(await status(get("/api/fees/report", w.teacher1.token)), 403);
    assert.equal(await status(get("/api/fees/report", w.s1.token)), 403);
    assert.equal(await status(get("/api/fees/plans", w.s1.token)), 403);
  });

  test("a user who must change their password is refused", async () => {
    const fresh = await createUser(api, w.adminA, { username: `must${w.tag}`, firstName: "Must", lastName: "Change", role: "teacher", mustChangePassword: true });
    assert.equal(await status(get("/api/lectures", fresh.token)), 403);
  });
});

describe("enquiries", () => {
  let lead;

  test("staff create, assignment notifies, and a teacher sees only their own", async () => {
    lead = await ok(post("/api/enquiries", w.adminA, {
      name: "Asha Rao", phone: "9000000001", courseId: courseA._id, source: "website", assignedTo: w.teacher1.user._id, nextFollowUpDate: "2020-01-01", note: "Called first",
    }), 201);
    assert.equal(lead.status, "new");
    assert.equal(lead.notes[0].body, "Called first");
    assert.equal(await Notification.countDocuments({ userId: w.teacher1.user._id, type: "enquiry", relatedId: lead._id }), 1);

    const other = await ok(post("/api/enquiries", manager.token, { name: "Other Lead", email: "other@example.test" }), 201);
    const asTeacher = await ok(get("/api/enquiries", w.teacher1.token));
    assert.deepEqual(asTeacher.enquiries.map((e) => e._id), [lead._id]);
    assert.equal(await status(get(`/api/enquiries/${other._id}`, w.teacher1.token)), 404);
    assert.equal(await status(get(`/api/enquiries/${lead._id}`, w.teacher2.token)), 404);
    assert.equal(await status(put(`/api/enquiries/${other._id}`, w.teacher1.token, { status: "lost" })), 404);
    // A filter can't widen a teacher's view.
    assert.equal((await ok(get(`/api/enquiries?assignedTo=${w.teacher2.user._id}`, w.teacher1.token))).total, 1);
    assert.equal((await ok(get("/api/enquiries", w.adminA))).total, 2);
    assert.equal((await ok(get("/api/enquiries", manager.token))).total, 2);
  });

  test("a teacher's new lead is theirs, and they can't reassign it", async () => {
    const mine = await ok(post("/api/enquiries", w.teacher2.token, { name: "Teach Lead", phone: "9000000002", assignedTo: w.teacher1.user._id }), 201);
    assert.equal(mine.assignedTo, w.teacher2.user._id);
    assert.equal(await status(put(`/api/enquiries/${mine._id}`, w.teacher2.token, { assignedTo: w.teacher1.user._id })), 403);
    assert.equal(await status(api.del(`/api/enquiries/${mine._id}`, { token: w.teacher2.token })), 403);
    await ok(api.del(`/api/enquiries/${mine._id}`, { token: w.adminA }));
    assert.equal(await status(get(`/api/enquiries/${mine._id}`, w.adminA)), 404);
  });

  test("search, filters, follow-ups due and the notes timeline", async () => {
    assert.equal((await ok(get("/api/enquiries?q=asha", w.adminA))).total, 1);
    assert.equal((await ok(get("/api/enquiries?q=.*", w.adminA))).total, 0);
    assert.equal((await ok(get("/api/enquiries?source=website", w.adminA))).total, 1);
    const due = await ok(get("/api/enquiries?due=true", w.adminA));
    assert.equal(due.dueCount, 1);
    assert.equal(due.enquiries[0]._id, lead._id);
    const noted = await ok(post(`/api/enquiries/${lead._id}/notes`, w.teacher1.token, { body: "Parent will visit" }), 201);
    assert.equal(noted.notes.length, 2);
    assert.equal(noted.notes[1].authorName, "Tea One");
    await ok(put(`/api/enquiries/${lead._id}`, w.teacher1.token, { status: "follow_up", nextFollowUpDate: FUTURE }));
    assert.equal((await ok(get("/api/enquiries", w.adminA))).dueCount, 0);
  });

  test("bad input is refused", async () => {
    assert.equal(await status(post("/api/enquiries", w.adminA, { name: "No contact" })), 400);
    assert.equal(await status(post("/api/enquiries", w.adminA, { name: "X", phone: "1", status: "banana" })), 400);
    assert.equal(await status(post("/api/enquiries", w.adminA, { name: "X", phone: "1", nextFollowUpDate: "soon" })), 400);
    assert.equal(await status(post("/api/enquiries", w.adminA, { name: "X", email: "not-an-email" })), 400);
  });

  test("IDs from another organization are refused", async () => {
    assert.equal(await status(get(`/api/enquiries/${lead._id}`, w.adminB)), 404);
    assert.equal(await status(put(`/api/enquiries/${lead._id}`, w.adminB, { status: "lost" })), 404);
    assert.equal(await status(post(`/api/enquiries/${lead._id}/notes`, w.adminB, { body: "x" })), 404);
    assert.equal(await status(api.del(`/api/enquiries/${lead._id}`, { token: w.adminB })), 404);
    assert.equal(await status(post("/api/enquiries", w.adminA, { name: "X", phone: "1", courseId: courseB._id })), 400);
    assert.equal(await status(post("/api/enquiries", w.adminB, { name: "X", phone: "1", assignedTo: w.teacher1.user._id })), 400);
    assert.equal((await ok(get("/api/enquiries", w.adminB))).total, 0);
  });

  test("a client-supplied organization is ignored", async () => {
    const made = await ok(post("/api/enquiries", w.adminB, { name: "Scoped", phone: "1", organizationId: w.A.organization._id }), 201);
    assert.equal(made.organizationId, w.B.organization._id);
    await ok(api.del(`/api/enquiries/${made._id}`, { token: w.adminB }));
  });
});

describe("admissions", () => {
  let enquiry;
  let application;
  const email = () => `applicant${w.tag}@example.test`;
  const apply = (token, fields) => post("/api/admissions", token, {
    firstName: "Ravi", lastName: "Kumar", email: email(), parentPhone: "9111111111", education: "Grade 12", courseId: courseA._id, batchId: batchA._id, ...fields,
  });

  test("an application needs a matching course and batch from this organization", async () => {
    enquiry = await ok(post("/api/enquiries", w.adminA, { name: "Ravi Kumar", phone: "9000000003" }), 201);
    assert.equal(await status(apply(w.adminA, { batchId: batchB._id })), 400);
    assert.equal(await status(apply(w.adminA, { courseId: courseB._id })), 400);
    assert.equal(await status(apply(w.adminA, { enquiryId: new mongoose.Types.ObjectId().toString() })), 400);
    assert.equal(await status(apply(w.adminA, { email: "bad" })), 400);
    const otherCourse = await makeCourse(w.adminA, "Chemistry");
    assert.equal(await status(apply(w.adminA, { courseId: otherCourse._id })), 400);
    application = await ok(apply(manager.token, { enquiryId: enquiry._id }), 201);
    assert.equal(application.status, "applied");
  });

  test("an enquiry has one live application", async () => {
    assert.equal(await status(apply(w.adminA, { enquiryId: enquiry._id })), 409);
  });

  test("only the admin approves, and enrolling needs approval first", async () => {
    assert.equal(await status(post(`/api/admissions/${application._id}/review`, manager.token, { decision: "approved" })), 403);
    assert.equal(await status(post(`/api/admissions/${application._id}/enrol`, manager.token)), 403);
    assert.equal(await status(post(`/api/admissions/${application._id}/enrol`, w.adminA)), 409);
    assert.equal(await status(post(`/api/admissions/${application._id}/review`, w.adminA, { decision: "maybe" })), 400);
    assert.equal(await status(post(`/api/admissions/${application._id}/review`, w.adminB, { decision: "approved" })), 404);
    await ok(post(`/api/admissions/${application._id}/review`, w.adminA, { decision: "approved" }));
    assert.equal(await status(post(`/api/admissions/${application._id}/review`, w.adminA, { decision: "rejected" })), 409);
    assert.equal(await status(post(`/api/admissions/${application._id}/enrol`, w.adminB)), 404);
  });

  test("simultaneous enrolling makes one user, shows the password once, and the student can sign in", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => post(`/api/admissions/${application._id}/enrol`, w.adminA)));
    const created = results.filter((r) => r.status === 201);
    assert.equal(created.length, 1, JSON.stringify(results.map((r) => [r.status, r.body])));
    assert.ok(results.every((r) => [200, 201].includes(r.status)));
    assert.equal(results.filter((r) => r.body.tempPassword).length, 1);
    const { student, tempPassword } = created[0].body;
    assert.equal(await User.countDocuments({ email: email() }), 1);

    const again = await ok(post(`/api/admissions/${application._id}/enrol`, w.adminA));
    assert.equal(again.alreadyEnrolled, true);
    assert.equal(again.tempPassword, undefined);
    assert.equal(String(again.student._id), String(student._id));

    const saved = await User.findById(student._id).lean();
    assert.equal(saved.role, "student");
    assert.equal(saved.parentWhatsapp, "9111111111");
    assert.equal(saved.mustChangePassword, true);
    assert.equal(String(saved.assignedTeacher), w.teacher1.user._id);
    assert.equal(String(saved.organizationId), w.A.organization._id);

    const batch = await ok(get(`/api/batches/${batchA._id}`, w.adminA));
    assert.equal(batch.students.filter((s) => String(s._id) === String(student._id)).length, 1);
    assert.equal((await ok(get(`/api/enquiries/${enquiry._id}`, w.adminA))).status, "completed");

    const session = await login(api, student.username, tempPassword);
    assert.ok(session.token);
    await ok(post(`/api/admissions/${application._id}/enrol`, w.adminA));
    assert.equal(await status(api.del(`/api/admissions/${application._id}`, { token: w.adminA })), 409);
  });

  test("a failed enrolment changes nothing and can be retried", async () => {
    const taken = await ok(apply(w.adminA, { email: `clash${w.tag}@example.test` }), 201);
    await ok(post(`/api/admissions/${taken._id}/review`, w.adminA, { decision: "approved" }));
    await createUser(api, w.adminA, { username: `clash${w.tag}x`, email: `clash${w.tag}@example.test`, firstName: "Al", lastName: "Ready", role: "student" }, { loginAs: false });
    assert.equal(await status(post(`/api/admissions/${taken._id}/enrol`, w.adminA)), 409);
    assert.equal((await ok(get(`/api/admissions/${taken._id}`, w.adminA))).status, "approved");
    await ok(api.del(`/api/admissions/${taken._id}`, { token: w.adminA }));
  });

  test("the batch is optional: a student joins the course now and a batch later", async () => {
    // Its own course and batch, so the lecture tests below still count only their students.
    const bio = await makeCourse(w.adminA, "Biology");
    const bioBatch = await makeBatch(w.adminA, bio._id, w.teacher1.user._id, "Biology Morning");
    const mail = `nobatch${w.tag}@example.test`;
    assert.equal(await status(apply(w.adminA, { email: mail, courseId: undefined, batchId: undefined })), 400);
    const pending = await ok(apply(w.adminA, { email: mail, courseId: bio._id, batchId: undefined }), 201);
    assert.equal(pending.batchId, null);
    assert.equal(pending.courseId.title, bio.title);
    await ok(post(`/api/admissions/${pending._id}/review`, w.adminA, { decision: "approved" }));
    const { student } = await ok(post(`/api/admissions/${pending._id}/enrol`, w.adminA), 201);

    const saved = await User.findById(student._id).lean();
    assert.deepEqual(saved.courseIds.map(String), [bio._id]);
    assert.ok(!saved.assignedTeacher);
    assert.equal((await ok(get(`/api/batches/${bioBatch._id}`, w.adminA))).students.some((s) => String(s._id) === String(student._id)), false);

    const find = async (query) => (await ok(get(`/api/students?${query}`, w.adminA))).students.find((s) => String(s._id) === String(student._id));
    const listed = await find(`courseId=${bio._id}`);
    assert.deepEqual(listed.batches, []);
    assert.deepEqual(listed.courses.map((c) => c.title), [bio.title]);

    await ok(post("/api/students/assign", w.adminA, { studentIds: [student._id], batchId: bioBatch._id }));
    assert.deepEqual((await find(`batchId=${bioBatch._id}&courseId=${bio._id}`)).batches.map((b) => b._id), [bioBatch._id]);
    const after = await ok(get(`/api/admissions/${pending._id}`, w.adminA));
    assert.equal(after.status, "enrolled");
    assert.equal(after.batchId, null);
    assert.equal(after.courseId.title, bio.title);
  });

  test("admission fees: checked, editable before enrolling, billed once with the first receipt", async () => {
    // Its own course and batch, so the lecture and report tests below count only their own data.
    const acc = await makeCourse(w.adminA, "Accounts");
    const accBatch = await makeBatch(w.adminA, acc._id, w.teacher1.user._id, "Accounts Morning");
    const mail = `fees${w.tag}@example.test`;
    assert.equal(await status(apply(w.adminA, { email: mail, totalFeeMinor: 1000000, paidAtAdmissionMinor: 1500000 })), 400);
    assert.equal(await status(apply(w.adminA, { email: mail, totalFeeMinor: -5 })), 400);
    assert.equal(await status(apply(w.adminA, { email: mail, totalFeeMinor: 1000000, paidAtAdmissionMinor: 100, paymentMethod: "gold" })), 400);
    // The manager who made the application corrects its fees before it is enrolled.
    const draft = await ok(apply(manager.token, { email: mail, courseId: acc._id, batchId: accBatch._id, totalFeeMinor: 4000000, paidAtAdmissionMinor: 500000, paymentMethod: "upi" }), 201);
    const fixed = await ok(put(`/api/admissions/${draft._id}`, manager.token, {
      firstName: "Ravi", lastName: "Kumar", email: mail, education: "Grade 12", courseId: acc._id, batchId: accBatch._id,
      totalFeeMinor: 5000000, paidAtAdmissionMinor: 2000000, paymentMethod: "upi", feeDueDate: "2099-01-31",
    }));
    assert.deepEqual([fixed.totalFeeMinor, fixed.paidAtAdmissionMinor, fixed.paymentMethod], [5000000, 2000000, "upi"]);
    const Log = require("../models/ActivityLog");
    assert.ok(await Log.exists({ action: "admission_updated", details: /totalFeeMinor/ }));

    await ok(post(`/api/admissions/${draft._id}/review`, w.adminA, { decision: "approved" }));
    const enrolled = await ok(post(`/api/admissions/${draft._id}/enrol`, w.adminA), 201);
    assert.match(enrolled.student.userId, /\d+$/);
    await ok(post(`/api/admissions/${draft._id}/enrol`, w.adminA)); // a repeat bills nothing more

    const account = await ok(get(`/api/fees/students/${enrolled.student._id}`, w.adminA));
    assert.equal(account.invoices.length, 1);
    assert.deepEqual([account.summary.billedMinor, account.summary.paidMinor, account.summary.outstandingMinor], [5000000, 2000000, 3000000]);
    assert.equal(account.invoices[0].dueDate, "2099-01-31");
    assert.equal(account.payments.length, 1);
    assert.deepEqual([account.payments[0].amountMinor, account.payments[0].method, account.payments[0].receiptKey], [2000000, "upi", `${account.invoices[0].invoiceKey}-R1`]);
    assert.equal(String(enrolled.admission.invoiceId?._id || enrolled.admission.invoiceId), String(account.invoices[0]._id));
    assert.ok(await Log.exists({ action: "admission_enrolled" }));
    // Undo the receipt the usual way, so the collection report test below counts only its own payments.
    await ok(post(`/api/fees/payments/${account.payments[0]._id}/reverse`, w.adminA, { notes: "Test cleanup" }), 201);
  });

  test("students enrolled at the same moment get distinct, sequential User IDs", async () => {
    const ids = await makeCourse(w.adminA, "Statistics");
    const idsBatch = await makeBatch(w.adminA, ids._id, w.teacher1.user._id, "Statistics Morning");
    const drafts = [];
    for (let i = 0; i < 4; i += 1) {
      const draft = await ok(apply(w.adminA, { email: `seq${i}${w.tag}@example.test`, courseId: ids._id, batchId: idsBatch._id }), 201);
      await ok(post(`/api/admissions/${draft._id}/review`, w.adminA, { decision: "approved" }));
      drafts.push(draft);
    }
    const results = await Promise.all(drafts.map((d) => post(`/api/admissions/${d._id}/enrol`, w.adminA)));
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => [r.status, r.body.message])));
    const codes = results.map((r) => r.body.student.userId);
    assert.equal(new Set(codes).size, 4);
    const numbers = codes.map((c) => Number(c.match(/(\d+)$/)[1])).sort((a, b) => a - b);
    assert.deepEqual(numbers, [numbers[0], numbers[0] + 1, numbers[0] + 2, numbers[0] + 3]);
  });

  test("another organization can't read or change an application", async () => {
    assert.equal(await status(get(`/api/admissions/${application._id}`, w.adminB)), 404);
    assert.equal((await ok(get("/api/admissions", w.adminB))).total, 0);
  });
});

describe("fees", () => {
  let invoice;
  const invoiceFor = (student, amountMinor = 100000, dueDate = FUTURE) => ok(post("/api/fees/invoices", w.adminA, {
    studentId: student.user._id, title: "Term fee", amountMinor, dueDate,
  }), 201);
  const pay = (invoiceId, amountMinor, token = w.adminA) => post(`/api/fees/invoices/${invoiceId}/payments`, token, {
    amountMinor, date: today, method: "cash", reference: "R1", notes: "staff only",
  });

  test("status is computed from the amounts and the date", () => {
    const base = { amountMinor: 1000, paidMinor: 0, dueDate: "2026-06-10" };
    assert.equal(invoiceStatus(base, "2026-06-01"), "pending");
    assert.equal(invoiceStatus({ ...base, paidMinor: 1 }, "2026-06-10"), "partial");
    assert.equal(invoiceStatus(base, "2026-06-11"), "overdue");
    assert.equal(invoiceStatus({ ...base, paidMinor: 1 }, "2026-06-11"), "overdue");
    assert.equal(invoiceStatus({ ...base, paidMinor: 1000 }, "2026-06-11"), "paid");
    assert.equal(formatMinor(123405), "1234.05");
    assert.equal(formatMinor(7), "0.07");
    assert.ok(statusFilter("pending", "2026-06-01").$expr);
  });

  test("amounts must be whole positive paise", async () => {
    invoice = await invoiceFor(w.s1);
    assert.equal(invoice.status, "pending");
    assert.match(invoice.invoiceKey, /^INV-\d{6}$/);
    for (const amountMinor of [0, -5, 10.5, "100", 1e15]) {
      assert.equal(await status(post("/api/fees/invoices", w.adminA, { studentId: w.s1.user._id, title: "x", amountMinor, dueDate: FUTURE })), 400, String(amountMinor));
      assert.equal(await status(pay(invoice._id, amountMinor)), 400, String(amountMinor));
    }
    assert.equal(await status(post(`/api/fees/invoices/${invoice._id}/payments`, w.adminA, { amountMinor: 100, date: "2099-01-01", method: "cash" })), 400);
    assert.equal(await status(post(`/api/fees/invoices/${invoice._id}/payments`, w.adminA, { amountMinor: 100, date: today, method: "gold" })), 400);
  });

  test("only the admin writes; a manager reads and a teacher can't", async () => {
    assert.equal(await status(pay(invoice._id, 100, manager.token)), 403);
    assert.equal(await status(pay(invoice._id, 100, w.teacher1.token)), 403);
    assert.equal(await status(pay(invoice._id, 100, w.s1.token)), 403);
    assert.equal(await status(post("/api/fees/plans", manager.token, { name: "x", courseId: courseA._id, amountMinor: 100 })), 403);
    assert.equal((await ok(get("/api/fees/invoices", manager.token))).total >= 1, true);
    assert.equal(await status(get(`/api/fees/invoices/${invoice._id}`, w.teacher1.token)), 403);
  });

  test("overpayment is refused and partial payments add up", async () => {
    assert.equal(await status(pay(invoice._id, 100001)), 409);
    await ok(pay(invoice._id, 40000), 201);
    let current = await ok(get(`/api/fees/invoices/${invoice._id}`, w.adminA));
    assert.equal(current.status, "partial");
    assert.equal(current.balanceMinor, 60000);
    assert.equal(await status(pay(invoice._id, 60001)), 409);
    await ok(pay(invoice._id, 60000), 201);
    current = await ok(get(`/api/fees/invoices/${invoice._id}`, w.adminA));
    assert.equal(current.status, "paid");
    assert.equal(await status(pay(invoice._id, 1)), 409);
  });

  test("simultaneous payments can't over-collect", async () => {
    const target = await invoiceFor(w.s2, 10000);
    const results = await Promise.all(Array.from({ length: 8 }, () => pay(target._id, 3000)));
    assert.equal(results.filter((r) => r.status === 201).length, 3, JSON.stringify(results.map((r) => r.status)));
    assert.equal(results.filter((r) => r.status === 409).length, 5);
    const after = await ok(get(`/api/fees/invoices/${target._id}`, w.adminA));
    assert.equal(after.paidMinor, 9000);
    assert.equal(after.payments.length, 3);
    assert.equal(new Set(after.payments.map((p) => p.receiptKey)).size, 3);
  });

  test("a reversal is a new record, happens once, and frees the balance", async () => {
    const target = await invoiceFor(w.s2, 5000);
    const payment = await ok(pay(target._id, 5000), 201);
    assert.equal(await status(post(`/api/fees/payments/${payment._id}/reverse`, w.adminA, {})), 400);
    assert.equal(await status(post(`/api/fees/payments/${payment._id}/reverse`, manager.token, { notes: "x" })), 403);
    assert.equal(await status(post(`/api/fees/payments/${payment._id}/reverse`, w.adminB, { notes: "x" })), 404);
    assert.equal(await status(api.del(`/api/fees/invoices/${target._id}`, { token: w.adminA })), 409);

    const results = await Promise.all(Array.from({ length: 4 }, () => post(`/api/fees/payments/${payment._id}/reverse`, w.adminA, { notes: "Bounced" })));
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => r.status)));
    assert.equal(results.filter((r) => r.status === 409).length, 3);

    const after = await ok(get(`/api/fees/invoices/${target._id}`, w.adminA));
    assert.equal(after.paidMinor, 0);
    assert.equal(after.status, "pending");
    assert.equal(after.payments.length, 2);
    const [original, reversal] = after.payments;
    assert.equal(original.amountMinor, 5000);
    assert.equal(original.reversed, true);
    assert.equal(reversal.kind, "reversal");
    assert.equal(reversal.reversesId, payment._id);

    assert.equal(await status(post(`/api/fees/payments/${reversal._id}/reverse`, w.adminA, { notes: "x" })), 404);
    assert.equal(await status(put(`/api/fees/payments/${payment._id}`, w.adminA, { amountMinor: 1 })), 404);
    assert.equal((await ok(get(`/api/fees/payments/${payment._id}`, w.adminA))).reversed, true);
    await ok(pay(target._id, 5000), 201);
  });

  test("an invoice can't drop below what is paid", async () => {
    const target = await invoiceFor(w.s2, 5000);
    await ok(pay(target._id, 2000), 201);
    assert.equal(await status(put(`/api/fees/invoices/${target._id}`, w.adminA, { amountMinor: 1999 })), 409);
    assert.equal((await ok(put(`/api/fees/invoices/${target._id}`, w.adminA, { amountMinor: 2000 }))).status, "paid");
  });

  test("a student reads only their own invoices and receipts, without staff notes", async () => {
    const mine = await ok(get("/api/fees/invoices", w.s1.token));
    assert.ok(mine.invoices.length >= 1);
    assert.ok(mine.invoices.every((i) => i.studentId === w.s1.user._id));
    const detail = await ok(get(`/api/fees/invoices/${invoice._id}`, w.s1.token));
    assert.equal(detail.payments[0].notes, undefined);
    assert.equal(detail.payments[0].recordedBy, undefined);
    const receipt = await ok(get(`/api/fees/payments/${detail.payments[0]._id}`, w.s1.token));
    assert.equal(receipt.invoice.invoiceKey, invoice.invoiceKey);
    assert.equal(receipt.notes, undefined);

    assert.equal(await status(get(`/api/fees/invoices/${invoice._id}`, w.s2.token)), 404);
    assert.equal(await status(get(`/api/fees/payments/${detail.payments[0]._id}`, w.s2.token)), 404);
    assert.ok((await ok(get(`/api/fees/invoices?studentId=${w.s1.user._id}`, w.s2.token))).invoices.every((i) => i.studentId === w.s2.user._id));
  });

  test("an admin edits an unpaid invoice's details, then deletes it", async () => {
    const draft = await ok(post("/api/fees/invoices", w.adminA, { studentId: w.s2.user._id, title: "Wrong fee", amountMinor: 5000, dueDate: FUTURE }), 201);
    const edited = await ok(put(`/api/fees/invoices/${draft._id}`, w.adminA, { title: "Lab fee", amountMinor: 7500, dueDate: "2099-12-31", notes: "Corrected" }));
    assert.equal(edited.title, "Lab fee");
    assert.equal(edited.amountMinor, 7500);
    assert.equal(edited.dueDate, "2099-12-31");
    assert.equal(edited.notes, "Corrected");
    assert.equal(await status(put(`/api/fees/invoices/${draft._id}`, w.teacher1.token, { title: "x" })), 403);
    await ok(api.del(`/api/fees/invoices/${draft._id}`, { token: w.adminA }));
    assert.equal(await status(get(`/api/fees/invoices/${draft._id}`, w.adminA)), 404);
  });

  test("another organization can't see or touch an invoice", async () => {
    assert.equal(await status(get(`/api/fees/invoices/${invoice._id}`, w.adminB)), 404);
    assert.equal(await status(post(`/api/fees/invoices/${invoice._id}/payments`, w.adminB, { amountMinor: 1, date: today, method: "cash" })), 404);
    assert.equal(await status(put(`/api/fees/invoices/${invoice._id}`, w.adminB, { title: "x" })), 404);
    assert.equal(await status(api.del(`/api/fees/invoices/${invoice._id}`, { token: w.adminB })), 404);
    assert.equal(await status(post("/api/fees/invoices", w.adminB, { studentId: w.s1.user._id, title: "x", amountMinor: 100, dueDate: FUTURE })), 400);
    assert.equal(await status(post("/api/fees/plans", w.adminB, { name: "x", batchId: batchA._id, amountMinor: 100 })), 400);
    assert.equal(await status(get(`/api/fees/invoices/${invoice._id}`, w.studentB.token)), 404);
  });

  test("a plan bills each student once per due date", async () => {
    assert.equal(await status(post("/api/fees/plans", w.adminA, { name: "x", amountMinor: 100 })), 400);
    assert.equal(await status(post("/api/fees/plans", w.adminA, { name: "x", amountMinor: 100, courseId: courseA._id, batchId: batchA._id })), 400);
    const plan = await ok(post("/api/fees/plans", w.adminA, { name: "Physics plan", courseId: courseA._id, amountMinor: 25000 }), 201);
    const first = await ok(post(`/api/fees/plans/${plan._id}/invoices`, w.adminA, { dueDate: "2020-02-01" }), 201);
    assert.ok(first.created >= 2, JSON.stringify(first));
    const second = await ok(post(`/api/fees/plans/${plan._id}/invoices`, w.adminA, { dueDate: "2020-02-01" }), 201);
    assert.equal(second.created, 0);
    assert.equal(second.skipped, first.created);
    assert.equal((await ok(get("/api/fees/invoices?status=overdue", w.adminA))).total, first.created);
    assert.equal(await status(post(`/api/fees/plans/${plan._id}/invoices`, w.adminB, { dueDate: "2020-02-01" })), 404);
  });

  test("the report nets reversals, and the CSV matches", async () => {
    // The collection report is the admin's alone; a manager's Fees switch is a per-student view.
    assert.equal(await status(get(`/api/fees/report?from=${today}&to=${today}`, manager.token)), 403);
    const report = await ok(get(`/api/fees/report?from=${today}&to=${today}`, w.adminA));
    const expected = 100000 + 9000 + 5000 + 2000;
    assert.equal(report.collectedMinor, expected);
    assert.equal(report.byMethod[0].method, "cash");
    assert.ok(report.overdueMinor >= 50000);
    assert.equal((await ok(get("/api/fees/report?from=2000-01-01&to=2000-01-02", w.adminA))).collectedMinor, 0);
    assert.equal(await status(get("/api/fees/report?from=nonsense", w.adminA)), 400);
    assert.equal((await ok(get("/api/fees/report", w.adminB))).collectedMinor, 0);

    const csv = await get(`/api/fees/report/export?from=${today}`, w.adminA);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type"), /text\/csv/);
    assert.match(csv.headers.get("content-disposition"), /fee-collection\.csv/);
    const text = csv.raw.toString("utf8");
    assert.match(text.split("\r\n")[0], /Receipt/);
    assert.match(text, /"600\.00"/);
    assert.match(text, /"50\.00"/);
  });
});

describe("lectures", () => {
  let lecture;
  const slot = (fields = {}) => ({ title: "Optics", batchId: batchA._id, date: "2099-03-02", startTime: "10:00", endTime: "11:00", room: "Room 1", ...fields });

  test("a new lecture tells the batch and the teacher", async () => {
    lecture = await ok(post("/api/lectures", w.adminA, slot()), 201);
    assert.equal(lecture.teacherId, w.teacher1.user._id);
    // s1, the student enrolled above, and the teacher.
    assert.equal(await Notification.countDocuments({ type: "lecture", relatedId: lecture._id }), 3);
    assert.equal(await Notification.countDocuments({ type: "lecture", relatedId: lecture._id, userId: w.s1.user._id }), 1);
    assert.equal(await Notification.countDocuments({ type: "lecture", relatedId: lecture._id, userId: w.s2.user._id }), 0);
  });

  test("clashes for the teacher or the batch are refused; neighbours and cancelled ones aren't", async () => {
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ startTime: "10:30", endTime: "11:30" }))), 409);
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ startTime: "09:00", endTime: "12:00" }))), 409);
    // Same batch with another teacher, and same teacher with another batch.
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ teacherId: w.teacher2.user._id }))), 409);
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ batchId: batchA2._id, teacherId: w.teacher1.user._id }))), 409);
    await ok(post("/api/lectures", w.adminA, slot({ startTime: "11:00", endTime: "12:00" })), 201);
    await ok(post("/api/lectures", w.adminA, slot({ batchId: batchA2._id, teacherId: w.teacher2.user._id })), 201);

    const moved = await ok(post("/api/lectures", w.adminA, slot({ date: "2099-03-03" })), 201);
    assert.equal(await status(put(`/api/lectures/${moved._id}`, w.adminA, { date: "2099-03-02" })), 409);
    await ok(put(`/api/lectures/${moved._id}`, w.adminA, { status: "cancelled" }));
    await ok(post("/api/lectures", w.adminA, slot({ date: "2099-03-03" })), 201);
    assert.equal(await status(put(`/api/lectures/${moved._id}`, w.adminA, { status: "scheduled" })), 409);
    await ok(put(`/api/lectures/${lecture._id}`, w.adminA, { room: "Room 2" }));
  });

  test("simultaneous bookings of one slot leave one lecture", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => post("/api/lectures", w.adminA, slot({ date: "2099-04-01" }))));
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => r.status)));
    assert.equal(results.filter((r) => r.status === 409).length, 5);
  });

  test("bad times and dates are refused", async () => {
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ startTime: "11:00", endTime: "10:00" }))), 400);
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ startTime: "25:00" }))), 400);
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ date: "tomorrow" }))), 400);
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ title: " " }))), 400);
  });

  test("a teacher manages only their own lectures and batches", async () => {
    const mine = await ok(get("/api/lectures", w.teacher1.token));
    assert.ok(mine.length >= 1);
    assert.ok(mine.every((l) => l.teacherId._id === w.teacher1.user._id));
    assert.equal(await status(get(`/api/lectures/${lecture._id}`, w.teacher2.token)), 404);
    assert.equal(await status(put(`/api/lectures/${lecture._id}`, w.teacher2.token, { status: "cancelled" })), 404);
    assert.equal(await status(api.del(`/api/lectures/${lecture._id}`, { token: w.teacher2.token })), 404);
    assert.equal(await status(post("/api/lectures", w.teacher2.token, slot({ date: "2099-05-01" }))), 400);
    assert.equal(await status(put(`/api/lectures/${lecture._id}`, w.teacher1.token, { teacherId: w.teacher2.user._id })), 403);
    const own = await ok(post("/api/lectures", w.teacher1.token, slot({ date: "2099-05-01", teacherId: w.teacher2.user._id })), 201);
    assert.equal(own.teacherId, w.teacher1.user._id);
    await ok(api.del(`/api/lectures/${own._id}`, { token: w.teacher1.token }));
    assert.equal(await status(get(`/api/lectures/${own._id}`, w.adminA)), 404);
  });

  test("admins see all, managers only the lectures they scheduled, students only their batches and can't write", async () => {
    assert.equal((await ok(get("/api/lectures?from=2099-03-02&to=2099-03-02", w.adminA))).length, 3);
    // The admin scheduled these: a manager neither sees nor changes them.
    assert.equal((await ok(get("/api/lectures?from=2099-03-02&to=2099-03-02", manager.token))).length, 0);
    assert.equal(await status(put(`/api/lectures/${lecture._id}`, manager.token, { notes: "Bring notes" })), 404);
    const own = await ok(post("/api/lectures", manager.token, slot({ date: "2099-05-09" })), 201);
    await ok(put(`/api/lectures/${own._id}`, manager.token, { notes: "Bring notes" }));
    assert.equal((await ok(get("/api/lectures?from=2099-05-09&to=2099-05-09", manager.token))).length, 1);
    await ok(put(`/api/lectures/${lecture._id}`, w.adminA, { notes: "Bring notes" }));
    const seen = await ok(get("/api/lectures?from=2099-03-02&to=2099-03-02", w.s1.token));
    assert.equal(seen.length, 2);
    assert.ok(seen.every((l) => l.batchId._id === batchA._id));
    assert.equal(await status(get(`/api/lectures/${lecture._id}`, w.s1.token)), 200);
    assert.equal(await status(get(`/api/lectures/${lecture._id}`, w.s2.token)), 404);
    assert.equal(await status(post("/api/lectures", w.s1.token, slot({ date: "2099-05-02" }))), 403);
    assert.equal(await status(put(`/api/lectures/${lecture._id}`, w.s1.token, { status: "cancelled" })), 403);
    assert.equal(await status(api.del(`/api/lectures/${lecture._id}`, { token: w.s1.token })), 403);
  });

  test("another organization is refused", async () => {
    assert.equal(await status(get(`/api/lectures/${lecture._id}`, w.adminB)), 404);
    assert.equal(await status(put(`/api/lectures/${lecture._id}`, w.adminB, { status: "cancelled" })), 404);
    assert.equal(await status(post("/api/lectures", w.adminB, slot())), 400);
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ batchId: batchB._id, date: "2099-05-03" }))), 400);
    assert.equal(await status(post("/api/lectures", w.adminA, slot({ date: "2099-05-03", teacherId: w.B.admin._id }))), 400);
    assert.equal((await ok(get("/api/lectures", w.studentB.token))).length, 0);
  });
});

describe("assistant", () => {
  const academyStudent = { role: "student", orgType: "academy", features: {} };

  test("pages and drafts follow role, organization type and feature", () => {
    assert.equal(resolvePage("fees", academyStudent).path, "/fees");
    assert.equal(resolvePage("enquiries", academyStudent), null);
    assert.equal(resolvePage("fees", { role: "teacher", orgType: "academy", features: {} }), null);
    assert.equal(resolvePage("fees", { ...academyStudent, features: { fees: false } }), null);
    assert.equal(resolvePage("lectures", { role: "employee", orgType: "company", features: {} }), null);
    const teacher = { role: "teacher", orgType: "academy", features: {} };
    assert.equal(resolveAction({ key: "lecture", values: { title: "Optics", startTime: "bad" } }, teacher).fields.find((f) => f.name === "startTime").value, "");
    assert.equal(resolveAction({ key: "enquiry", values: { name: "A" } }, teacher).path, "/api/enquiries");
    assert.equal(resolveAction({ key: "lecture", values: {} }, academyStudent), null);
    assert.equal(resolveAction({ key: "enquiry", values: {} }, { ...teacher, features: { crm: false } }), null);
  });

  test("no draft approves, enrols or records a payment", () => {
    const { actions } = catalog({ role: "org_admin", orgType: "academy", features: {} });
    assert.doesNotMatch(actions, /payment|enrol|approve|admission/i);
  });

  test("record questions match in all four languages, only for allowed roles", () => {
    const fees = ["What are my fees?", "meri fees kitni baki hai", "मेरी फीस बताओ", "میری فیس بتائیں"];
    for (const q of fees) assert.ok(matchRecords(q, "student", "academy", {}).includes("fees"), q);
    const lectures = ["my lectures this week", "meri class kab hai", "मेरा लेक्चर कब है", "میرا لیکچر کب ہے"];
    for (const q of lectures) {
      assert.ok(matchRecords(q, "student", "academy", {}).includes("lectures"), q);
      assert.ok(matchRecords(q, "teacher", "academy", {}).includes("lectures"), q);
    }
    assert.deepEqual(matchRecords("my fees", "teacher", "academy", {}), []);
    assert.deepEqual(matchRecords("my fees", "employee", "company", {}), []);
    assert.deepEqual(matchRecords("my lectures", "student", "company", {}), []);
    assert.deepEqual(matchRecords("my fees", "student", "academy", { fees: false }), []);
    assert.deepEqual(matchRecords("my lectures", "student", "academy", { lectures: false }), []);
    assert.deepEqual(matchRecords("how do I pay my fees?", "student", "academy", {}), []);
  });

  test("readers return only the signed-in user's rows", async () => {
    const s1 = await User.findById(w.s1.user._id).lean();
    const s2 = await User.findById(w.s2.user._id).lean();
    const t2 = await User.findById(w.teacher2.user._id).lean();
    const one = await readRecords(["fees", "lectures"], s1, "127.0.0.1");
    const two = await readRecords(["fees", "lectures"], s2, "127.0.0.1");
    assert.ok(one.fees.some((row) => row.amount === 1000 && row.status === "paid"));
    assert.equal(two.fees.some((row) => row.amount === 1000), false);
    assert.ok(one.lectures.every((row) => row.batch === "Physics Morning"));
    assert.ok(two.lectures.every((row) => row.batch === "Physics Evening"));
    assert.ok((await readRecords(["lectures"], t2, "127.0.0.1")).lectures.every((row) => row.batch === "Physics Evening"));
  });
});

test("deleting an organization removes its academy records", async () => {
  const extra = { name: `Gone ${w.tag}`, type: "academy", adminFirstName: "A", adminLastName: "B", adminEmail: `gone${w.tag}@example.test`, adminUsername: `gone${w.tag}`, adminPassword: "OrgAdmin#2026" };
  const made = await ok(post("/api/organizations", w.superToken, extra), 201);
  const orgId = made.organization._id;
  const admin = (await login(api, extra.adminUsername, extra.adminPassword)).token;
  const teacher = await createUser(api, admin, { username: `gonet${w.tag}`, firstName: "T", lastName: "T", role: "teacher" }, { loginAs: false });
  const student = await createUser(api, admin, { username: `gones${w.tag}`, firstName: "S", lastName: "S", role: "student" }, { loginAs: false });
  const course = await makeCourse(admin, "Gone");
  const batch = await makeBatch(admin, course._id, teacher.user._id, "Gone batch", [student.user._id]);
  await ok(post("/api/enquiries", admin, { name: "L", phone: "1" }), 201);
  await ok(post("/api/admissions", admin, { firstName: "A", lastName: "B", email: `gonea${w.tag}@example.test`, education: "Grade 12", courseId: course._id, batchId: batch._id }), 201);
  await ok(post("/api/fees/plans", admin, { name: "P", batchId: batch._id, amountMinor: 100 }), 201);
  const invoice = await ok(post("/api/fees/invoices", admin, { studentId: student.user._id, title: "T", amountMinor: 100, dueDate: FUTURE }), 201);
  await ok(post(`/api/fees/invoices/${invoice._id}/payments`, admin, { amountMinor: 100, date: today, method: "cash" }), 201);
  await ok(post("/api/lectures", admin, { title: "L", batchId: batch._id, date: FUTURE, startTime: "09:00", endTime: "10:00" }), 201);

  await ok(api.del(`/api/organizations/${orgId}`, { token: w.superToken }));
  for (const name of ["Enquiry", "Admission", "FeePlan", "FeeInvoice", "FeePayment", "Lecture", "AcademyCounter"]) {
    assert.equal(await require(`../models/${name}`).countDocuments({ organizationId: orgId }), 0, name);
  }
});
