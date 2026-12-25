const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

// The student sheet: username, password and name make a student, the fee columns make an invoice and a payment.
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

const P = "Akbar@1234";
const rows = [
  { username: "asha1", password: P, name: "Asha Khan", phone: "9876543210", location: "Pune", course: "AI Mastery", totalFees: "25,000", received: "10000", balance: "15000", joiningDate: "05/01/2026", paymentStatus: "Partial" },
  { username: "ravi1", password: P, name: "Ravi", phone: "9876500001", totalFees: "", received: "" },
  { username: "Asha1", password: P, name: "Asha again", phone: "98765 43210" },
  { username: "bad1", password: P, name: "Bad Balance", phone: "9000000001", totalFees: "100", received: "50", balance: "60" },
  { username: "", password: "", name: "", phone: "9000000002" },
];

test("a preview saves nothing, and the import creates students, invoices and payments", async () => {
  const preview = await api.post("/api/users/import-students", { token: w.adminA, body: { rows, dryRun: true } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.valid, 3);
  assert.deepEqual(preview.body.duplicates.map((d) => d.row), [4]);
  assert.deepEqual(preview.body.failed.map((f) => f.row), [6], "only the row without username and name is held back");
  assert.match(preview.body.failed[0].message, /username and name are required/);
  assert.match(preview.body.warnings.find((x) => x.row === 5).messages.join(" "), /Sheet balance 60.00/, "a wrong balance is a warning, not a rejection");

  const done = await api.post("/api/users/import-students", { token: w.adminA, body: { rows } });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.created, 3);
  assert.equal(done.body.invoices, 2);

  const users = (await api.get("/api/users", { token: w.adminA })).body;
  const asha = users.find((u) => u.username === "asha1");
  assert.equal(asha.role, "student");
  assert.equal(asha.lastName, "Khan");
  assert.equal(asha.location, "Pune");
  assert.match(asha.email, /@students\.invalid$/);

  const { invoices } = (await api.get(`/api/fees/invoices?studentId=${asha._id}`, { token: w.adminA })).body;
  const [invoice] = invoices;
  assert.equal(invoice.amountMinor, 2500000);
  assert.equal(invoice.paidMinor, 1000000);
  assert.ok(invoice.dueDate > "2026-01-05", "a Partial row joined earlier is due on the import day, not overdue");
  assert.equal(invoice.status, "partial");

  const again = await api.post("/api/users/import-students", { token: w.adminA, body: { rows: rows.slice(0, 1), dryRun: true } });
  assert.equal(again.body.created, 0, "the same username isn't imported twice");
  assert.equal(again.body.unchanged, 1);
});

test("only an org admin can import students", async () => {
  const res = await api.post("/api/users/import-students", { token: w.teacher1.token, body: { rows, dryRun: true } });
  assert.equal(res.status, 403);
});

test("a sheet without passwords, with split names and its own Student User IDs, adds those students", async () => {
  const sheet = [
    { row: 2, userId: "AK5001", username: "ak5001", name: "Kaif", lastName: ".", phone: "9867992499", whatsapp: "7304095411", location: "Cheeta camp", education: "Not provided", joiningDate: "46341" },
    { row: 3, userId: "AK5002", username: "ak5002", name: "Abdul Rahim", lastName: "Shaikh", phone: "9137961894", joiningDate: "2026-12-05" },
    { row: 4, userId: "AK5002", username: "ak5003", name: "Same", lastName: "Id" },
  ];
  const preview = await api.post("/api/users/import-students", { token: w.adminA, body: { rows: sheet, dryRun: true } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.valid, 2, JSON.stringify(preview.body.failed));
  assert.equal(preview.body.failed.length, 1);
  assert.match(preview.body.failed[0].message, /User ID AK5002 is already used/);
  assert.ok(preview.body.warnings.every((x) => /No password/.test(x.messages.join(" "))), "the missing password is only a note");

  const done = await api.post("/api/users/import-students", { token: w.adminA, body: { rows: sheet.slice(0, 2) } });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.created, 2);
  assert.ok(!JSON.stringify(done.body).includes("assword\":\""), "no password comes back");
  const users = (await api.get("/api/users", { token: w.adminA })).body;
  const kaif = users.find((u) => u.username === "ak5001");
  assert.equal(kaif.userId, "AK5001");
  assert.equal(kaif.firstName, "Kaif");
  assert.equal(kaif.lastName, "-", "a lone dot is no last name");
  assert.equal(kaif.joiningDate, "2026-11-15", "Excel's day number 46341 is the calendar date");
  const rahim = users.find((u) => u.username === "ak5002");
  assert.equal(`${rahim.firstName} ${rahim.lastName}`, "Abdul Rahim Shaikh");
  const login = await api.post("/api/auth/login", { body: { credential: "ak5001", password: "" } });
  assert.notEqual(login.status, 200, "no sign-in until Reset Password");

  const again = await api.post("/api/users/import-students", { token: w.adminA, body: { rows: sheet.slice(0, 2) } });
  assert.equal(again.body.created, 0, "uploading the same file again adds nobody twice");
});

test("deleting a student removes them and their fee records, and only on the delete itself", async () => {
  const sheet = [{ row: 2, username: "del1", name: "Delete Me", totalFees: "10000", received: "4000", joiningDate: "2026-01-05" }];
  const done = await api.post("/api/users/import-students", { token: w.adminA, body: { rows: sheet } });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  const student = (await api.get("/api/users", { token: w.adminA })).body.find((u) => u.username === "del1");

  const impact = await api.get(`/api/users/${student._id}/delete-impact`, { token: w.adminA });
  assert.equal(impact.status, 200);
  const count = (label) => impact.body.items.find((i) => i.label === label)?.count;
  assert.equal(count("Fee invoices"), 1);
  assert.equal(count("Fee payments"), 1);
  const still = (await api.get(`/api/fees/invoices?studentId=${student._id}`, { token: w.adminA })).body.invoices;
  assert.equal(still.length, 1, "looking at the impact deletes nothing");

  const gone = await api.del(`/api/users/${student._id}`, { token: w.adminA });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.ok((await api.get("/api/users", { token: w.adminA })).body.every((u) => u.username !== "del1"));
  const after = await api.get(`/api/fees/invoices?studentId=${student._id}`, { token: w.adminA });
  assert.equal((after.body.invoices || []).length, 0, "the student's invoices are gone with them");
});
