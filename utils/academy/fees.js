const { currentConnection } = require("../tenancy");
const FeeInvoice = require("../../models/FeeInvoice");
const FeePayment = require("../../models/FeePayment");
const { httpError } = require("../identity");
const { getOrgToday } = require("../orgTime");
const { optionalText, oneOf, reserveNumbers } = require("./access");

const INVOICE_STATUSES = ["pending", "partial", "paid", "overdue", "bad_debt"];
const MAX_MINOR = 1e12;

function minorAmount(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_MINOR) throw httpError(400, `${label} must be a positive whole number of paise`);
  return value;
}

const formatMinor = (minor) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;

function invoiceStatus(invoice, today) {
  if (invoice.paidMinor >= invoice.amountMinor) return "paid";
  if (invoice.badDebt) return "bad_debt";
  if (invoice.dueDate < today) return "overdue";
  return invoice.paidMinor > 0 ? "partial" : "pending";
}

const withStatus = (invoice, today) => ({ ...invoice, status: invoiceStatus(invoice, today), balanceMinor: invoice.amountMinor - invoice.paidMinor });

// invoiceStatus as a database filter, so lists can filter and page on it.
function statusFilter(status, today) {
  const unpaid = { $expr: { $lt: ["$paidMinor", "$amountMinor"] }, badDebt: { $ne: true } };
  if (status === "paid") return { $expr: { $gte: ["$paidMinor", "$amountMinor"] } };
  if (status === "bad_debt") return { ...unpaid, badDebt: true };
  if (status === "overdue") return { ...unpaid, dueDate: { $lt: today } };
  if (status === "partial") return { ...unpaid, dueDate: { $gte: today }, paidMinor: { $gt: 0 } };
  return { ...unpaid, dueDate: { $gte: today }, paidMinor: 0 };
}

const nextInvoiceKey = async (organizationId) => formatInvoiceKey(await reserveNumbers(organizationId, "invoice"));
const formatInvoiceKey = (number) => `INV-${String(number).padStart(6, "0")}`;

// Students see what's on their receipt, not staff notes or who keyed it in.
function paymentView(payment, reversalIds, forStudent) {
  const { notes, recordedBy, ...open } = payment;
  return { ...open, ...(forStudent ? {} : { notes, recordedBy }), reversed: reversalIds.has(String(payment._id)) };
}

async function invoicePayments(invoice, forStudent) {
  const rows = await FeePayment.find({ organizationId: invoice.organizationId, invoiceId: invoice._id })
    .populate("recordedBy", "firstName lastName").sort({ createdAt: 1 }).lean();
  const reversed = new Set(rows.filter((r) => r.kind === "reversal").map((r) => String(r.reversesId)));
  return rows.map((row) => paymentView(row, reversed, forStudent));
}

// One invoice with its payments. `studentId` limits it to that student's own.
async function invoiceDetail(organizationId, invoiceId, { studentId } = {}) {
  const invoice = await FeeInvoice.findOne({ _id: invoiceId, organizationId, isActive: true, ...(studentId ? { studentId } : {}) }).lean();
  if (!invoice) return null;
  if (studentId) delete invoice.reviewNotes;
  const today = await getOrgToday(organizationId);
  return { ...withStatus(invoice, today), payments: await invoicePayments(invoice, !!studentId) };
}

async function receiptDetail(organizationId, paymentId, { studentId } = {}) {
  const payment = await FeePayment.findOne({ _id: paymentId, organizationId, ...(studentId ? { studentId } : {}) })
    .populate("recordedBy", "firstName lastName").lean();
  if (!payment) return null;
  const [invoice, reversal] = await Promise.all([
    FeeInvoice.findOne({ _id: payment.invoiceId, organizationId }).select("invoiceKey title studentName amountMinor").lean(),
    payment.kind === "payment" ? FeePayment.exists({ organizationId, reversesId: payment._id }) : null,
  ]);
  const reversed = new Set(reversal ? [String(payment._id)] : []);
  return { ...paymentView(payment, reversed, !!studentId), invoice };
}

// A student's overall fee status from their invoices (each already withStatus): none, paid, partial, pending or overdue.
function accountStatus(invoices) {
  if (!invoices.length) return "none";
  const unpaid = invoices.filter((i) => i.balanceMinor > 0);
  if (unpaid.some((i) => i.status === "overdue")) return "overdue";
  if (!unpaid.length) return "paid";
  if (unpaid.every((i) => i.status === "bad_debt")) return "bad_debt";
  return invoices.some((i) => i.paidMinor > 0) ? "partial" : "pending";
}

// One student's fees for staff: the same invoices and payments the Fees pages read, never a copy.
async function studentAccount(organizationId, studentId) {
  const today = await getOrgToday(organizationId);
  const [rows, paymentRows] = await Promise.all([
    FeeInvoice.find({ organizationId, studentId, isActive: true }).sort({ dueDate: -1 }).limit(500).lean(),
    FeePayment.find({ organizationId, studentId }).populate("recordedBy", "firstName lastName")
      .populate("invoiceId", "invoiceKey title isActive").sort({ date: -1, createdAt: -1 }).limit(2000).lean(),
  ]);
  const invoices = rows.map((row) => withStatus(row, today));
  const reversed = new Set(paymentRows.filter((p) => p.kind === "reversal").map((p) => String(p.reversesId)));
  const payments = paymentRows.filter((p) => p.invoiceId?.isActive).map((p) => paymentView(p, reversed, false));
  const unpaid = invoices.filter((i) => i.balanceMinor > 0);
  const total = (list, field) => list.reduce((sum, i) => sum + i[field], 0);
  const overdueMinor = total(unpaid.filter((i) => i.status === "overdue"), "balanceMinor");
  const outstandingMinor = total(unpaid, "balanceMinor");
  const paidMinor = total(invoices, "paidMinor");
  const status = accountStatus(invoices);
  return {
    summary: {
      billedMinor: total(invoices, "amountMinor"), paidMinor, outstandingMinor, overdueMinor, status,
      nextDueDate: unpaid.map((i) => i.dueDate).filter((d) => d >= today).sort()[0] || "",
    },
    invoices,
    payments,
  };
}

async function inTransaction(work) {
  const session = await currentConnection().startSession();
  let result;
  try {
    await session.withTransaction(async () => { result = await work(session); });
  } finally {
    await session.endSession();
  }
  return result;
}

const receiptKey = (invoice) => `${invoice.invoiceKey}-R${invoice.receiptCount}`;

// The conditional update is the overpayment guard: it only matches while the
// amount still fits, so simultaneous payments can't over-collect.
async function recordPayment(organizationId, invoiceId, actor, input) {
  const amountMinor = minorAmount(input.amountMinor, "Amount");
  const method = oneOf(input.method, FeePayment.METHODS, "payment method");
  const today = await getOrgToday(organizationId);
  if (input.date > today) throw httpError(400, "The payment date can't be in the future");
  const live = { _id: invoiceId, organizationId, isActive: true };
  if (!(await FeeInvoice.exists(live))) throw httpError(404, "Invoice not found");

  return inTransaction(async (session) => {
    const invoice = await FeeInvoice.findOneAndUpdate(
      { ...live, $expr: { $lte: [{ $add: ["$paidMinor", amountMinor] }, "$amountMinor"] } },
      { $inc: { paidMinor: amountMinor, receiptCount: 1 } },
      { new: true, session }
    );
    if (!invoice) throw httpError(409, "This payment is more than the balance due");
    const [payment] = await FeePayment.create([{
      organizationId,
      invoiceId: invoice._id,
      studentId: invoice.studentId,
      receiptKey: receiptKey(invoice),
      amountMinor,
      date: input.date,
      method,
      reference: optionalText(input.reference, "Reference", 120),
      notes: optionalText(input.notes, "Notes", 2000),
      recordedBy: actor._id,
    }], { session });
    return payment;
  });
}

async function reversePayment(organizationId, paymentId, actor, input) {
  const reason = optionalText(input.notes, "Reason", 2000);
  if (!reason) throw httpError(400, "A reason is required");
  const original = await FeePayment.findOne({ _id: paymentId, organizationId, kind: "payment" }).lean();
  if (!original) throw httpError(404, "Payment not found");
  const today = await getOrgToday(organizationId);

  return inTransaction(async (session) => {
    // Writing the invoice first makes simultaneous reversals queue, so the check below sees the winner.
    const invoice = await FeeInvoice.findOneAndUpdate(
      { _id: original.invoiceId, organizationId, paidMinor: { $gte: original.amountMinor } },
      { $inc: { paidMinor: -original.amountMinor, receiptCount: 1 } },
      { new: true, session }
    );
    if (!invoice) throw httpError(409, "This payment can't be reversed");
    if (await FeePayment.exists({ organizationId, reversesId: original._id }).session(session)) throw httpError(409, "This payment is already reversed");
    const [reversal] = await FeePayment.create([{
      organizationId,
      invoiceId: original.invoiceId,
      studentId: original.studentId,
      receiptKey: receiptKey(invoice),
      kind: "reversal",
      reversesId: original._id,
      amountMinor: original.amountMinor,
      date: today,
      method: original.method,
      reference: original.receiptKey,
      notes: reason,
      recordedBy: actor._id,
    }], { session });
    return reversal;
  });
}

module.exports = {
  INVOICE_STATUSES, minorAmount, formatMinor, invoiceStatus, withStatus, statusFilter, formatInvoiceKey, nextInvoiceKey,
  invoiceDetail, receiptDetail, recordPayment, reversePayment, studentAccount, accountStatus, inTransaction,
};
