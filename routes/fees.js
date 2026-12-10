const express = require("express");
const mongoose = require("mongoose");
const FeePlan = require("../models/FeePlan");
const FeeInvoice = require("../models/FeeInvoice");
const { createReminder } = require("../utils/reminders");
const FeePayment = require("../models/FeePayment");
const Course = require("../models/Course");
const Batch = require("../models/Batch");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { can } = require("../utils/permissions");
const { assertInOrganization, assertOrgUsers } = require("../utils/refs");
const { isValidDateString } = require("../utils/dates");
const { getOrgToday } = require("../utils/orgTime");
const { sendCsv } = require("../utils/csv");
const { escapeRegex } = require("../utils/mcq/scope");
const { requireAcademy, allowRoles, personName, optionalText, requiredText, dateOrEmpty, reserveNumbers, pageOf } = require("../utils/academy/access");
const fees = require("../utils/academy/fees");
const { studentInvoices, studentInvoice, studentReceipt } = require("../utils/academy/studentRecords");

const router = express.Router();
const MAX_EXPORT = 5000;

router.use(authMiddleware, requireAcademy("fees"), allowRoles("org_admin", "manager", "teacher", "employee", "member", "student"));

// Staff with the Fees switch get a limited view: one student's fees at a time (the shared auth
// middleware has already checked the switch). Organization totals, the collection report, exports
// and every change to fees are the admin's alone, whatever else a person has been given.
const staffOnly = allowRoles("org_admin", "manager", "teacher", "employee", "member");
// Payments and receipts behind an invoice need their own switch.
const seesHistory = (user) => user.role === "org_admin" || can(user, "feeHistory");
const adminOnly = allowRoles("org_admin");

function requiredDate(value, label) {
  if (!isValidDateString(value)) throw httpError(400, `${label} must be a valid YYYY-MM-DD date`);
  return value;
}

function idParam(req, label) {
  if (!isObjectId(req.params.id)) throw httpError(404, `${label} not found`);
  return req.params.id;
}

// Plans

router.get("/plans", staffOnly, asyncHandler(async (req, res) => {
  res.json(await FeePlan.find({ organizationId: req.user.organizationId, isActive: true })
    .populate("courseId", "title").populate("batchId", "batchName").sort({ createdAt: -1 }).limit(500).lean());
}));

router.post("/plans", adminOnly, asyncHandler(async (req, res) => {
  const { organizationId, _id } = req.user;
  const { body } = req;
  if (!body.courseId === !body.batchId) throw httpError(400, "Choose a course or a batch");
  const [courseId] = await assertInOrganization(Course, body.courseId, organizationId, "courseId", { isActive: true });
  const [batchId] = await assertInOrganization(Batch, body.batchId, organizationId, "batchId", { isActive: true });
  const plan = await FeePlan.create({
    organizationId, courseId, batchId, createdBy: _id,
    name: requiredText(body.name, "Name", 150),
    amountMinor: fees.minorAmount(body.amountMinor, "Amount"),
  });
  res.status(201).json(plan);
}));

const loadPlan = async (req) => {
  const plan = await FeePlan.findOne({ _id: idParam(req, "Plan"), organizationId: req.user.organizationId, isActive: true });
  if (!plan) throw httpError(404, "Plan not found");
  return plan;
};

router.put("/plans/:id", adminOnly, asyncHandler(async (req, res) => {
  const plan = await loadPlan(req);
  if (req.body.name !== undefined) plan.name = requiredText(req.body.name, "Name", 150);
  if (req.body.amountMinor !== undefined) plan.amountMinor = fees.minorAmount(req.body.amountMinor, "Amount");
  await plan.save();
  res.json(plan);
}));

router.delete("/plans/:id", adminOnly, asyncHandler(async (req, res) => {
  const plan = await loadPlan(req);
  plan.isActive = false;
  await plan.save();
  res.json({ message: "Plan deleted" });
}));

async function planStudents(plan) {
  const { organizationId, batchId, courseId } = plan;
  const batches = await Batch.find({ organizationId, isActive: true, ...(batchId ? { _id: batchId } : { courseId }) }).distinct("students");
  return User.find({ _id: { $in: batches }, organizationId, role: "student", isActive: true }).select("firstName lastName").lean();
}

// Bills every current student of the plan once for this due date. Running it
// again, say for students who joined since, skips those already billed.
router.post("/plans/:id/invoices", adminOnly, asyncHandler(async (req, res) => {
  const plan = await loadPlan(req);
  const { organizationId } = plan;
  const dueDate = requiredDate(req.body.dueDate, "Due date");
  const students = await planStudents(plan);
  if (!students.length) throw httpError(400, "This plan has no students yet");

  const billed = await FeeInvoice.find({ organizationId, planId: plan._id, dueDate, isActive: true }).distinct("studentId");
  const done = new Set(billed.map(String));
  const fresh = students.filter((s) => !done.has(String(s._id)));
  if (!fresh.length) return res.status(201).json({ created: 0, skipped: students.length });

  const last = await reserveNumbers(organizationId, "invoice", fresh.length);
  const title = optionalText(req.body.title, "Title", 150) || plan.name;
  const docs = fresh.map((student, i) => ({
    organizationId,
    invoiceKey: fees.formatInvoiceKey(last - fresh.length + 1 + i),
    studentId: student._id,
    studentName: personName(student),
    planId: plan._id,
    title,
    amountMinor: plan.amountMinor,
    dueDate,
    createdBy: req.user._id,
  }));
  // A simultaneous run can win some rows; the unique key turns those into skips.
  let created = docs.length;
  await FeeInvoice.insertMany(docs, { ordered: false }).catch((err) => {
    if (err.code !== 11000) throw err;
    created = err.result?.insertedCount ?? 0;
  });
  res.status(201).json({ created, skipped: students.length - created });
}));

// Invoices

router.get("/invoices", asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  if (role === "student") {
    const invoices = await studentInvoices(organizationId, _id);
    return res.json({ invoices, total: invoices.length, pages: 1 });
  }
  const { query } = req;
  const today = await getOrgToday(organizationId);
  const filter = { organizationId, isActive: true };
  if (fees.INVOICE_STATUSES.includes(query.status)) Object.assign(filter, fees.statusFilter(query.status, today));
  if (isObjectId(String(query.studentId ?? ""))) filter.studentId = String(query.studentId);
  if (query.q) {
    const pattern = new RegExp(escapeRegex(String(query.q).slice(0, 100)), "i");
    // Also by the student's username or student ID, which live on the account, not the invoice.
    const byAccount = await User.find({ organizationId, role: "student", $or: [{ username: pattern }, { userId: pattern }] }).limit(500).distinct("_id");
    filter.$or = [{ studentName: pattern }, { invoiceKey: pattern }, { title: pattern }, { studentId: { $in: byAccount } }];
  }
  const { limit, skip } = pageOf(query);
  const [rows, total] = await Promise.all([
    FeeInvoice.find(filter).populate("studentId", "username userId course joiningDate").sort({ dueDate: 1, createdAt: -1 }).skip(skip).limit(limit).lean(),
    FeeInvoice.countDocuments(filter),
  ]);
  res.json({ invoices: rows.map((row) => fees.withStatus(row, today)), total, pages: Math.ceil(total / limit) });
}));

router.get("/invoices/:id", asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  const id = idParam(req, "Invoice");
  const invoice = role === "student" ? await studentInvoice(organizationId, _id, id) : await fees.invoiceDetail(organizationId, id);
  if (!invoice) throw httpError(404, "Invoice not found");
  if (role !== "student" && !seesHistory(req.user)) Object.assign(invoice, { payments: [], paymentsHidden: true });
  res.json(invoice);
}));

// A timed payment reminder on an invoice, for the staff member setting it (students can't).
router.post("/invoices/:id/reminders", staffOnly, asyncHandler(async (req, res) => {
  const id = idParam(req, "Invoice");
  const invoice = await FeeInvoice.findOne({ _id: id, organizationId: req.user.organizationId, isActive: true }).select("studentName title invoiceKey").lean();
  if (!invoice) throw httpError(404, "Invoice not found");
  const note = String(req.body.note || "").slice(0, 500);
  res.status(201).json(await createReminder(req.user, { kind: "fee", refId: invoice._id, subject: `${invoice.studentName} · ${invoice.invoiceKey} ${invoice.title}`, dueAt: req.body.dueAt, note }));
}));

router.post("/invoices", adminOnly, asyncHandler(async (req, res) => {
  const { organizationId, _id } = req.user;
  const { body } = req;
  const [studentId] = await assertOrgUsers(body.studentId, organizationId, "studentId", { roles: ["student"] });
  if (!studentId) throw httpError(400, "Choose a student");
  const student = await User.findById(studentId).select("firstName lastName").lean();
  const fields = {
    title: requiredText(body.title, "Title", 150),
    amountMinor: fees.minorAmount(body.amountMinor, "Amount"),
    dueDate: requiredDate(body.dueDate, "Due date"),
    notes: optionalText(body.notes, "Notes", 2000),
  };
  const invoice = await FeeInvoice.create({
    organizationId, studentId, studentName: personName(student), createdBy: _id, ...fields,
    invoiceKey: await fees.nextInvoiceKey(organizationId),
  });
  res.status(201).json(fees.withStatus(invoice.toObject(), await getOrgToday(organizationId)));
}));

router.put("/invoices/:id", adminOnly, asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const { body } = req;
  const update = {};
  if (body.title !== undefined) update.title = requiredText(body.title, "Title", 150);
  if (body.dueDate !== undefined) update.dueDate = requiredDate(body.dueDate, "Due date");
  if (body.notes !== undefined) update.notes = optionalText(body.notes, "Notes", 2000);
  if (body.amountMinor !== undefined) update.amountMinor = fees.minorAmount(body.amountMinor, "Amount");
  if (body.badDebt !== undefined) update.badDebt = body.badDebt === true;
  const id = idParam(req, "Invoice");
  const invoice = await FeeInvoice.findOneAndUpdate(
    { _id: id, organizationId, isActive: true, ...(update.amountMinor ? { paidMinor: { $lte: update.amountMinor } } : {}) },
    { $set: update },
    { new: true }
  ).lean();
  if (!invoice) {
    if (await FeeInvoice.exists({ _id: id, organizationId, isActive: true })) throw httpError(409, "The amount can't be less than what's already paid");
    throw httpError(404, "Invoice not found");
  }
  res.json(fees.withStatus(invoice, await getOrgToday(organizationId)));
}));

router.delete("/invoices/:id", adminOnly, asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const id = idParam(req, "Invoice");
  const invoice = await FeeInvoice.findOneAndUpdate({ _id: id, organizationId, isActive: true, paidMinor: 0 }, { isActive: false });
  if (!invoice) {
    if (await FeeInvoice.exists({ _id: id, organizationId, isActive: true })) throw httpError(409, "Reverse its payments before deleting this invoice");
    throw httpError(404, "Invoice not found");
  }
  res.json({ message: "Invoice deleted" });
}));

// A student's whole account, for the Fees & Payments section of their profile.
router.get("/students/:id", staffOnly, asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const [studentId] = await assertOrgUsers(idParam(req, "Student"), organizationId, "studentId", { roles: ["student"], activeOnly: false });
  const account = await fees.studentAccount(organizationId, studentId);
  if (!seesHistory(req.user)) Object.assign(account, { payments: [], paymentsHidden: true });
  res.json(account);
}));

// Payments

router.post("/invoices/:id/payments", adminOnly, asyncHandler(async (req, res) => {
  const date = requiredDate(req.body.date, "Payment date");
  const payment = await fees.recordPayment(req.user.organizationId, idParam(req, "Invoice"), req.user, { ...req.body, date });
  res.status(201).json(payment);
}));

router.post("/payments/:id/reverse", adminOnly, asyncHandler(async (req, res) => {
  res.status(201).json(await fees.reversePayment(req.user.organizationId, idParam(req, "Payment"), req.user, req.body));
}));

router.get("/payments/:id", asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  const id = idParam(req, "Receipt");
  if (role !== "student" && !seesHistory(req.user)) throw httpError(403, "Ask your admin for the Fee Payment History permission");
  const receipt = role === "student" ? await studentReceipt(organizationId, _id, id) : await fees.receiptDetail(organizationId, id);
  if (!receipt) throw httpError(404, "Receipt not found");
  res.json(receipt);
}));

// Collection report

function paymentMatch(req) {
  const from = dateOrEmpty(req.query.from, "From date");
  const to = dateOrEmpty(req.query.to, "To date");
  const organizationId = new mongoose.Types.ObjectId(String(req.user.organizationId));
  return { organizationId, ...(from || to ? { date: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {}) };
}
const signed = { $cond: [{ $eq: ["$kind", "payment"] }, "$amountMinor", { $multiply: ["$amountMinor", -1] }] };

router.get("/report", adminOnly, asyncHandler(async (req, res) => {
  const match = paymentMatch(req);
  const today = await getOrgToday(req.user.organizationId);
  const balance = { $subtract: ["$amountMinor", "$paidMinor"] };
  const [byMethod, [opening], [invoices]] = await Promise.all([
    // Collections are real payments. Amounts the student import brought in as already received are
    // opening balances, reported apart so they don't look like money collected on those dates.
    FeePayment.aggregate([
      { $match: { ...match, imported: { $ne: true } } },
      { $group: { _id: "$method", netMinor: { $sum: signed } } },
      { $sort: { netMinor: -1 } },
    ]),
    FeePayment.aggregate([{ $match: { ...match, imported: true } }, { $group: { _id: null, netMinor: { $sum: signed } } }]),
    FeeInvoice.aggregate([
      { $match: { organizationId: match.organizationId, isActive: true } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          billedMinor: { $sum: "$amountMinor" },
          outstandingMinor: { $sum: balance },
          overdueMinor: { $sum: { $cond: [{ $and: [{ $lt: ["$dueDate", today] }, { $ne: ["$badDebt", true] }] }, balance, 0] } },
          overdueCount: { $sum: { $cond: [{ $and: [{ $lt: ["$dueDate", today] }, { $gt: [balance, 0] }, { $ne: ["$badDebt", true] }] }, 1, 0] } },
          badDebtMinor: { $sum: { $cond: [{ $eq: ["$badDebt", true] }, balance, 0] } },
        },
      },
    ]),
  ]);
  res.json({
    collectedMinor: byMethod.reduce((sum, row) => sum + row.netMinor, 0),
    byMethod: byMethod.map((row) => ({ method: row._id, netMinor: row.netMinor })),
    count: invoices?.count || 0,
    billedMinor: invoices?.billedMinor || 0,
    outstandingMinor: invoices?.outstandingMinor || 0,
    overdueMinor: invoices?.overdueMinor || 0,
    overdueCount: invoices?.overdueCount || 0,
    badDebtMinor: invoices?.badDebtMinor || 0,
    importedMinor: opening?.netMinor || 0,
  });
}));

router.get("/report/export", adminOnly, asyncHandler(async (req, res) => {
  const rows = await FeePayment.find(paymentMatch(req))
    .populate("invoiceId", "invoiceKey title studentName").populate("recordedBy", "firstName lastName")
    .sort({ date: 1, createdAt: 1 }).limit(MAX_EXPORT).lean();
  const head = ["Receipt", "Date", "Student", "Invoice", "Fee", "Method", "Reference", "Received", "Reversed", "Recorded by"];
  sendCsv(res, "fee-collection.csv", [head, ...rows.map((p) => [
    p.receiptKey, p.date, p.invoiceId?.studentName, p.invoiceId?.invoiceKey, p.invoiceId?.title, p.method, p.imported ? `${p.reference} (opening balance)` : p.reference,
    p.kind === "payment" ? fees.formatMinor(p.amountMinor) : "",
    p.kind === "reversal" ? fees.formatMinor(p.amountMinor) : "",
    personName(p.recordedBy),
  ])]);
}));

module.exports = router;
