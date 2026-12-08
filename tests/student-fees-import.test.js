const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, login } = require("./helpers");

let server;
let api;
let w;
let User;

const today = new Date().toISOString().slice(0, 10);
const FUTURE = "2099-06-01";
const PAST = "2026-01-05";

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  User = require("../models/User");
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

const account = (student, token = w.adminA) => api.get(`/api/fees/students/${student.user._id}`, { token });

describe("a student's fees on their profile", () => {
  let current;
  let overdue;
  before(async () => {
    const make = (title, amountMinor, dueDate) => api.post("/api/fees/invoices", { token: w.adminA, body: { studentId: w.s1.user._id, title, amountMinor, dueDate } });
    current = (await make("Term fee", 100000, FUTURE)).body;
    overdue = (await make("Exam fee", 50000, PAST)).body;
  });

  test("shows the same invoices and payments as the Fees module, with correct balances", async () => {
    const pay = (invoice, amountMinor) => api.post(`/api/fees/invoices/${invoice._id}/payments`, { token: w.adminA, body: { amountMinor, date: today, method: "upi", reference: "TXN-1", notes: "first part" } });
    assert.equal((await pay(current, 40000)).status, 201);

    let res = await account(w.s1);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.summary, { billedMinor: 150000, paidMinor: 40000, outstandingMinor: 110000, overdueMinor: 50000, status: "overdue", nextDueDate: FUTURE });
    const byKey = Object.fromEntries(res.body.invoices.map((i) => [i.invoiceKey, i]));
    assert.equal(byKey[current.invoiceKey].status, "partial");
    assert.equal(byKey[current.invoiceKey].balanceMinor, 60000);
    assert.equal(byKey[overdue.invoiceKey].status, "overdue");
    assert.equal(res.body.payments.length, 1);
    const [payment] = res.body.payments;
    assert.equal(payment.invoiceId.invoiceKey, current.invoiceKey);
    assert.equal(payment.reference, "TXN-1");
    assert.equal(payment.notes, "first part");

    const list = await api.get(`/api/fees/invoices?studentId=${w.s1.user._id}`, { token: w.adminA });
    assert.equal(list.body.total, res.body.invoices.length, "no extra or missing invoices");

    // Paying the rest marks the invoice paid; paying the overdue one clears the account.
    assert.equal((await pay(current, 60000)).status, 201);
    assert.equal((await pay(overdue, 50000)).status, 201);
    res = await account(w.s1);
    assert.equal(res.body.summary.status, "paid");
    assert.equal(res.body.summary.outstandingMinor, 0);
    assert.equal(res.body.summary.nextDueDate, "");
    assert.ok(res.body.invoices.every((i) => i.status === "paid"));
    assert.equal(res.body.payments.length, 3);
  });

  test("shows only that student's records, to staff of the same academy", async () => {
    const other = await account(w.s2);
    assert.equal(other.status, 200);
    assert.equal(other.body.invoices.length, 0);
    assert.equal(other.body.summary.status, "none");
    assert.equal((await account(w.s1, w.teacher1.token)).status, 403, "teachers have no Fees access");
    assert.equal((await account(w.s1, w.s1.token)).status, 403, "students read their own fees on My Fees");
    assert.equal((await account(w.studentB)).status, 400, "another academy's student");
    assert.equal((await account(w.teacher1)).status, 400, "not a student");
    assert.equal((await account(w.s1, w.adminC)).status, 403, "a company has no Fees");
  });
});

describe("Excel member import", () => {
  const rows = () => [
    { firstName: "Imp", lastName: "One", username: `imp1${w.tag}`, email: `imp1${w.tag}@example.test`, role: "Employee", password: "Member#2026a", phone: "9000000001" },
    { firstName: "Imp", lastName: "Two", username: `imp2${w.tag}`, email: `imp2${w.tag}@example.test`, role: "manager", status: "Inactive", location: "Required" },
    { firstName: "", lastName: "Three", username: `imp3${w.tag}`, email: `imp3${w.tag}@example.test`, role: "employee" },
    { firstName: "Imp", lastName: "Four", username: `imp4${w.tag}`, email: `imp4${w.tag}@example.test`, role: "Wizard" },
    { firstName: "Imp", lastName: "Again", username: `IMP1${w.tag}`, email: `other${w.tag}@example.test`, role: "employee" },
    { firstName: "Imp", lastName: "Taken", username: w.e1.user.username, email: `new${w.tag}@example.test`, role: "employee" },
    { firstName: "Imp", lastName: "Mail", username: `imp7${w.tag}`, email: w.e2.user.email.toUpperCase(), role: "employee" },
    { firstName: "Imp", lastName: "Weak", username: `imp8${w.tag}`, email: `imp8${w.tag}@example.test`, role: "employee", password: "123" },
  ];

  test("the preview reports every row and saves nothing", async () => {
    const before = await User.countDocuments({});
    const res = await api.post("/api/users/import", { token: w.adminC, body: { rows: rows(), dryRun: true } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.total, 8);
    assert.equal(res.body.valid, 2);
    assert.equal(res.body.created, 0);
    assert.deepEqual(res.body.duplicates.map((d) => d.row), [6, 7, 8]);
    assert.deepEqual(res.body.failed.map((f) => f.row), [4, 5, 9]);
    assert.match(res.body.failed[0].message, /Missing First name/);
    assert.match(res.body.failed[1].message, /Unknown role "Wizard"/);
    assert.equal(await User.countDocuments({}), before);
  });

  test("creates valid rows through the normal member rules and never returns a password", async () => {
    const res = await api.post("/api/users/import", { token: w.adminC, body: { rows: rows() } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 2);
    assert.doesNotMatch(JSON.stringify(res.body), /Member#2026a|tempPassword/);

    const one = await User.findOne({ username: `imp1${w.tag}` }).lean();
    assert.equal(String(one.organizationId), String(w.C.organization._id));
    assert.equal(one.role, "employee");
    assert.equal(one.isActive, true);
    assert.ok(one.userId, "numbered like any new member");
    assert.equal(one.mustChangePassword, true);
    const two = await User.findOne({ username: `imp2${w.tag}` }).lean();
    assert.equal(two.isActive, false);
    assert.equal(two.locationRestrictionEnabled, true);

    const signedIn = await login(api, `imp1${w.tag}`, "Member#2026a");
    assert.equal(signedIn.user.role, "employee");
    assert.equal((await api.post("/api/users/import", { token: signedIn.token, body: { rows: rows() } })).status, 403);

    // Importing the same file again creates nobody.
    const again = await api.post("/api/users/import", { token: w.adminC, body: { rows: rows().slice(0, 2) } });
    assert.equal(again.body.created, 0);
    assert.equal(again.body.duplicates.length, 2);
  });

  test("only an organization admin imports, into their own organization", async () => {
    const row = [{ firstName: "No", lastName: "Way", username: `nope${w.tag}`, email: `nope${w.tag}@example.test`, role: "employee" }];
    assert.equal((await api.post("/api/users/import", { token: w.manager.token, body: { rows: row } })).status, 403);
    assert.equal((await api.post("/api/users/import", { token: w.e1.token, body: { rows: row } })).status, 403);
    assert.equal((await api.post("/api/users/import", { token: w.adminC, body: { rows: [] } })).status, 400);
    // The member import never creates students; they come through Admissions.
    const academy = await api.post("/api/users/import", { token: w.adminA, body: { dryRun: true, rows: [
      { ...row[0], role: "student" },
      { ...row[0], username: `stu${w.tag}`, email: `stu${w.tag}@example.test`, role: "Student", education: "Grade 11" },
    ] } });
    assert.equal(academy.status, 200);
    assert.ok(academy.body.failed.length === 2 && academy.body.failed.every((f) => /through Admissions/.test(f.message)));
    assert.equal(academy.body.valid, 0);
  });
});
