const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

// The student sheet: name and contact make a student, the fee columns make an invoice and a payment.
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

const rows = [
  { name: "Asha Khan", phone: "9876543210", location: "Pune", course: "AI Mastery", totalFees: "25,000", received: "10000", balance: "15000", joiningDate: "05/01/2026", paymentStatus: "Partial" },
  { name: "Ravi", phone: "9876500001", totalFees: "", received: "" },
  { name: "Asha again", phone: "98765 43210" },
  { name: "Bad Balance", phone: "9000000001", totalFees: "100", received: "50", balance: "60" },
  { name: "", phone: "9000000002" },
];

test("a preview saves nothing, and the import creates students, invoices and payments", async () => {
  const preview = await api.post("/api/users/import-students", { token: w.adminA, body: { rows, dryRun: true } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.valid, 3);
  assert.deepEqual(preview.body.duplicates.map((d) => d.row), [4]);
  assert.deepEqual(preview.body.failed.map((f) => f.row), [6], "only the row with nothing to identify it is blocked");
  assert.match(preview.body.warnings.find((x) => x.row === 5).messages.join(" "), /Sheet balance 60.00/, "a wrong balance is a warning, not a rejection");

  const done = await api.post("/api/users/import-students", { token: w.adminA, body: { rows } });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.created, 3);
  assert.equal(done.body.invoices, 2);

  const users = (await api.get("/api/users", { token: w.adminA })).body;
  const asha = users.find((u) => u.phone === "9876543210");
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
  assert.equal(again.body.duplicates.length, 1, "the same contact isn't imported twice");
});

test("only an org admin can import students", async () => {
  const res = await api.post("/api/users/import-students", { token: w.teacher1.token, body: { rows, dryRun: true } });
  assert.equal(res.status, 403);
});
