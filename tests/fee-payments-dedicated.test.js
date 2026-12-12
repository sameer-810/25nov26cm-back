// Recording fee payments for an organization on its own database. Model constants such as
// FeePayment.METHODS used to read as undefined there, so every payment failed with a 500.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");
const { encrypt } = require("../utils/leads");

let server;
let api;
let w;
let own;

async function withDb(uri, fn) {
  const conn = await mongoose.createConnection(uri).asPromise();
  try {
    return await fn(conn.db);
  } finally {
    await conn.close();
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const newInvoice = async (amountMinor) => {
  const res = await api.post("/api/fees/invoices", { token: w.adminB, body: { studentId: w.studentB.user._id, title: "Course fee", amountMinor, dueDate: today() } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body._id;
};
const pay = (id, body, token = w.adminB) => api.post(`/api/fees/invoices/${id}/payments`, { token, body: { date: today(), method: "cash", ...body } });
const detail = async (id) => (await api.get(`/api/fees/invoices/${id}`, { token: w.adminB })).body;

before(async () => {
  server = await startServer({ TENANT_ROUTE_TTL_MS: "300" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  own = server.extraDatabaseUri();
});

after(async () => {
  if (server) await server.stop();
});

describe("fee payments in an organization with its own database", () => {
  let historical;

  before(async () => {
    // A payment made before the move, as the Excel import or an earlier payment would have left it.
    historical = await newInvoice(1000000);
    assert.equal((await pay(historical, { amountMinor: 850000, method: "other", reference: "Excel import" })).status, 201);

    const orgId = new mongoose.Types.ObjectId(w.B.organization._id);
    await withDb(server.uri, async (shared) => withDb(own.uri, async (target) => {
      for (const { name } of await shared.listCollections().toArray()) {
        if (name === "organizations" || name.startsWith("system.")) continue;
        const docs = await shared.collection(name).find({ organizationId: orgId }).toArray();
        if (docs.length) await target.collection(name).insertMany(docs);
      }
      await shared.collection("organizations").updateOne({ _id: orgId }, { $set: { "database.mode": "dedicated", "database.uri": encrypt({ uri: own.uri }), "database.activatedAt": new Date() } });
    }));
    await new Promise((r) => setTimeout(r, 800));
  });

  test("the remaining ₹1,500 of an invoice with an earlier payment is recorded and closes it", async () => {
    const res = await pay(historical, { amountMinor: 150000, reference: "987987897" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.receiptKey.endsWith("-R2"), true);
    const inv = await detail(historical);
    assert.equal(inv.paidMinor, 1000000);
    assert.equal(inv.balanceMinor, 0);
    assert.equal(inv.status, "paid");
    assert.deepEqual(inv.payments.map((p) => p.amountMinor), [850000, 150000], "the earlier payment is kept");
    assert.equal(inv.payments[1].reference, "987987897");
    assert.ok(inv.payments[1].recordedBy, "who recorded it is kept");
    const id = new mongoose.Types.ObjectId(res.body._id);
    assert.equal(await withDb(own.uri, (d) => d.collection("feepayments").countDocuments({ _id: id })), 1);
    assert.equal(await withDb(server.uri, (d) => d.collection("feepayments").countDocuments({ _id: id })), 0);
  });

  test("a paid invoice takes no more payments", async () => {
    const res = await pay(historical, { amountMinor: 100 });
    assert.equal(res.status, 409);
    assert.equal((await detail(historical)).paidMinor, 1000000);
  });

  test("full, partial and remaining payments with every payment mode, with and without a reference", async () => {
    const full = await newInvoice(150000);
    assert.equal((await pay(full, { amountMinor: 150000, method: "cash" })).status, 201);
    assert.equal((await detail(full)).status, "paid");

    const split = await newInvoice(150000);
    assert.equal((await pay(split, { amountMinor: 50000, method: "upi", reference: "UPI-1" })).status, 201);
    let inv = await detail(split);
    assert.equal(inv.status, "partial");
    assert.equal(inv.balanceMinor, 100000);
    for (const method of ["bank_transfer", "card", "cheque", "other"]) {
      assert.equal((await pay(split, { amountMinor: 20000, method })).status, 201, method);
    }
    assert.equal((await pay(split, { amountMinor: 20000, method: "upi" })).status, 201);
    inv = await detail(split);
    assert.equal(inv.balanceMinor, 0);
    assert.equal(inv.status, "paid");
    assert.equal(inv.payments.length, 6);
  });

  test("bad input and overpayment are refused without changing the invoice", async () => {
    const id = await newInvoice(150000);
    for (const body of [{ amountMinor: 0 }, { amountMinor: -500 }, { amountMinor: 10.5 }, { amountMinor: "1500" }]) {
      assert.equal((await pay(id, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await pay(id, { amountMinor: 100, method: "crypto" })).status, 400);
    assert.equal((await pay(id, { amountMinor: 100, date: "12-12-2026" })).status, 400);
    assert.equal((await pay(id, { amountMinor: 100, date: "2999-01-01" })).status, 400);
    assert.equal((await pay(id, { amountMinor: 150001 })).status, 409);
    const inv = await detail(id);
    assert.equal(inv.paidMinor, 0);
    assert.equal(inv.status, "pending");
  });

  test("two simultaneous full payments record only one", async () => {
    const id = await newInvoice(150000);
    const results = await Promise.all([pay(id, { amountMinor: 150000 }), pay(id, { amountMinor: 150000 })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const inv = await detail(id);
    assert.equal(inv.paidMinor, 150000);
    assert.equal(inv.payments.length, 1);
  });

  test("only the organization admin can record a payment", async () => {
    const id = await newInvoice(150000);
    assert.equal((await pay(id, { amountMinor: 100 }, w.studentB.token)).status, 403);
    assert.equal((await pay(id, { amountMinor: 100 }, w.adminA)).status, 404, "another organization's admin");
    assert.equal((await detail(id)).paidMinor, 0);
  });

  test("a reversal still works and reopens the balance", async () => {
    const id = await newInvoice(150000);
    const paid = await pay(id, { amountMinor: 150000 });
    const rev = await api.post(`/api/fees/payments/${paid.body._id}/reverse`, { token: w.adminB, body: { notes: "Entered twice" } });
    assert.equal(rev.status, 201, JSON.stringify(rev.body));
    const inv = await detail(id);
    assert.equal(inv.balanceMinor, 150000);
    assert.equal(inv.payments.length, 2, "the original payment stays, with its reversal");
  });
});
