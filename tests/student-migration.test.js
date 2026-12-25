const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

// The academy's own student sheet: usernames and a shared temporary password, many blanks, legacy
// statuses and a few numbers that don't add up. Everything identifiable must come in.
let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

const tag = Date.now().toString(36).slice(-5);
const u = (n) => `MG${tag}${n}`;
const PASSWORD = "Akbar@1234";
const rows = [
  { row: 2, username: u(1), password: `mailto:${PASSWORD}`, name: "Shahid", location: "Cheeta camp", course: "Desktop", totalFees: "6000", received: "3000", balance: "3000", joiningDate: "2026-01-01", paymentStatus: "Bed Debts", extra: { "": "1" } },
  { row: 3, username: u(2), password: PASSWORD, name: "Soud Khan", course: "Infra Pro", totalFees: "25000", received: "25000", balance: "0", joiningDate: "4/14/2026", paymentStatus: "Completed", phone: "9137879428", whatsapp: "9137879428" },
  { row: 4, username: u(3), password: PASSWORD, name: "Zaid", course: "Full Stack", totalFees: "17000", received: "16000", balance: "0", joiningDate: "not a date", paymentStatus: "completed" },
  { row: 5, username: u(4), password: PASSWORD, name: "", course: "", totalFees: "", received: "", balance: "", paymentStatus: "" },
  { row: 6, username: u(5), password: PASSWORD, name: "Pending Person", course: "AWS", totalFees: "20000", received: "5000", balance: "15000", joiningDate: "46000", paymentStatus: "pending", email: "not-an-email" },
  { row: 7, username: u(1), password: PASSWORD, name: "Copy of Shahid" },
  { row: 8, username: "", name: "" },
  { row: 9, username: u(6), password: "", name: "No Password", course: "AWS", totalFees: "1000", received: "0" },
];

const post = (body) => api.post("/api/users/import-students", { token: w.adminA, body });
const invoicesOf = async (q) => (await api.get(`/api/fees/invoices?${q}`, { token: w.adminA })).body.invoices;
let report;

describe("importing incomplete student records", () => {
  test("holds back rows without a username or name and duplicates, and imports every other row", async () => {
    const preview = await post({ rows, dryRun: true, fileName: "students.xlsx" });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.valid, 5);
    assert.deepEqual(preview.body.duplicates.map((d) => d.row), [7]);
    assert.deepEqual(preview.body.failed.map((f) => f.row), [5, 8]);
    const failedOf = (row) => preview.body.failed.find((x) => x.row === row).message;
    assert.match(failedOf(5), /^No name:/);
    assert.match(failedOf(8), /^No username, name:/);

    const res = await post({ rows, fileName: "students.xlsx" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    report = res.body;
    assert.equal(report.created, 5);
    assert.equal(report.invoices, 5);
    assert.equal(report.failed.length, 2, "held-back rows are never created");
    assert.ok(report.incomplete >= 3, "empty contact or dates don't stop a row");
    assert.ok(!JSON.stringify(report).includes(PASSWORD), "passwords never come back");
    const warningsOf = (row) => report.warnings.find((x) => x.row === row)?.messages.join(" | ") || "";
    assert.match(warningsOf(4), /isn't a date/);
    assert.match(warningsOf(4), /still due/, "Completed with money still due is flagged");
    assert.match(warningsOf(4), /Sheet balance/);
    assert.match(warningsOf(6), /Email "not-an-email"/);
    assert.match(warningsOf(9), /No password/, "a row without a password is added and flagged");
    assert.equal(report.discrepancies, 1);
  });

  test("students sign in with the sheet's username and password, and must change it", async () => {
    const res = await api.post("/api/auth/login", { body: { username: u(1), password: PASSWORD } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.user.mustChangePassword, true);
    assert.equal(res.body.user.username, u(1).toLowerCase());
    assert.equal((await api.post("/api/auth/login", { body: { username: u(6), password: PASSWORD } })).status, 401, "a student added without a password can't sign in until Reset Password");
  });

  test("fee records keep the sheet's status, amounts and problems", async () => {
    const [shahid] = await invoicesOf(`q=${u(1)}`);
    assert.equal(shahid.studentName, "Shahid", "found by username");
    assert.equal(shahid.status, "bad_debt", "Bad debts stays Bad debt, not Unpaid");
    assert.equal(shahid.sourceStatus, "Bed Debts", "the sheet's word is kept as written");
    assert.equal(shahid.studentId.username, u(1).toLowerCase());
    assert.equal(shahid.studentId.course, "Desktop");
    assert.equal(shahid.studentId.joiningDate, "2026-01-01");

    const [soud] = await invoicesOf(`q=${u(2)}`);
    assert.equal(soud.status, "paid");
    assert.equal(soud.sourceStatus, "Completed");
    assert.equal(soud.studentId.joiningDate, "2026-04-14", "month-first text date read correctly");

    const [zaid] = await invoicesOf(`q=${u(3)}`);
    assert.equal(zaid.amountMinor, 1700000, "the sheet's total is kept");
    assert.equal(zaid.paidMinor, 1600000, "the sheet's received amount is kept");
    assert.notEqual(zaid.status, "paid", "Completed isn't trusted when money is still due");
    assert.equal(zaid.reviewNotes.length, 2);

    const [pending] = await invoicesOf(`q=${u(5)}`);
    assert.equal(pending.studentId.joiningDate, "2025-12-09", "an Excel day number becomes a date");
    assert.equal(pending.status, "partial");

    const bad = await invoicesOf("status=bad_debt");
    assert.ok(bad.some((i) => i._id === shahid._id));
    assert.ok(!(await invoicesOf("status=overdue")).some((i) => i._id === shahid._id), "a bad debt isn't also overdue");

    const detail = (await api.get(`/api/fees/invoices/${shahid._id}`, { token: w.adminA })).body;
    assert.equal(detail.payments.length, 1);
    assert.equal(detail.payments[0].imported, true, "the received amount is marked as an imported opening balance");
    const feeReport = (await api.get("/api/fees/report", { token: w.adminA })).body;
    assert.ok(feeReport.importedMinor >= 300000 + 2500000 + 1600000 + 500000);
    assert.ok(feeReport.badDebtMinor >= 300000);
  });

  test("the profile shows every imported detail, what is missing, and the original cells", async () => {
    const [soudInvoice] = await invoicesOf(`q=${u(2)}`);
    const profile = (await api.get(`/api/members/${soudInvoice.studentId._id}/profile`, { token: w.adminA })).body;
    const m = profile.member;
    assert.equal(`${m.firstName} ${m.lastName}`, "Soud Khan");
    assert.equal(m.course, "Infra Pro");
    assert.equal(m.phone, "9137879428");
    assert.equal(m.studentWhatsapp, "9137879428");
    assert.equal(m.email, "", "the stand-in address isn't shown as an email");
    assert.deepEqual(profile.sections.student.missing, ["Email", "Current education"]);
    assert.equal(profile.sections.student.import.original.paymentStatus, "Completed");
    assert.equal(profile.sections.student.import.original.password, undefined);

  });

  test("editing the profile and the fee record keeps both in step", async () => {
    const [invoice] = await invoicesOf(`q=${u(1)}`);
    const id = invoice.studentId._id;
    assert.equal((await api.put(`/api/users/${id}`, { token: w.adminA, body: { firstName: "Shahid", lastName: "Shaikh", phone: "9000012345", course: "Desktop Support" } })).status, 200);
    const [renamed] = await invoicesOf(`q=${u(1)}`);
    assert.equal(renamed.studentName, "Shahid Shaikh", "the fee record follows the profile's name");
    assert.equal(renamed.studentId.course, "Desktop Support");

    assert.equal((await api.put(`/api/fees/invoices/${invoice._id}`, { token: w.adminA, body: { badDebt: false } })).status, 200);
    const account = (await api.get(`/api/fees/students/${id}`, { token: w.adminA })).body;
    assert.notEqual(account.invoices[0].status, "bad_debt", "a change in Fees shows on the profile's fee section");
  });

  test("importing the same sheet again duplicates nothing and erases nothing", async () => {
    const before = (await invoicesOf(`q=MG${tag}`)).length;
    const again = await post({ rows: [{ ...rows[0], name: "Shahid Shaikh", phone: "", course: "" }, { ...rows[2], name: "Zaid Now" }, { ...rows[0], row: 10, name: "" }], fileName: "students.xlsx" });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.created, 0);
    assert.equal(again.body.updated, 1, "only the row that brings something new counts as updated");
    assert.equal(again.body.unchanged, 1);
    assert.match(again.body.failed[0].message, /^No name:/, "a row with an empty name is held back, not applied");
    assert.equal(again.body.invoices, 0, "fees are never billed twice");
    assert.equal((await invoicesOf(`q=MG${tag}`)).length, before);

    const users = (await api.get("/api/users?role=student", { token: w.adminA })).body;
    const shahid = users.find((x) => x.username === u(1).toLowerCase());
    assert.equal(shahid.lastName, "Shaikh", "the held-back row didn't undo the edit");
    assert.equal(shahid.phone, "9000012345", "an empty cell never clears a saved value");
    assert.equal(users.find((x) => x.username === u(3).toLowerCase()).lastName, "Now", "a changed name in the sheet updates the profile");
    assert.equal((await api.post("/api/auth/login", { body: { username: u(1), password: PASSWORD } })).status, 200, "the password is untouched");
  });

  test("a username of another account blocks the row; strict mode holds back rows with warnings", async () => {
    const taken = await post({ rows: [{ username: w.teacher1.user.username, name: "Impostor", password: PASSWORD }], dryRun: true });
    assert.match(taken.body.failed[0].message, /belongs to another account/);
    const strict = await post({ rows: [{ username: u(9), name: "Careful", password: PASSWORD, joiningDate: "31/31/2026" }], dryRun: true, strict: true });
    assert.equal(strict.body.valid, 0);
    assert.match(strict.body.failed[0].message, /Held back/);
  });
});
