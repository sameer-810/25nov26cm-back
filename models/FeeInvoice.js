const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Status isn't stored: it depends on today's date, so utils/academy/fees.js computes it.
const feeInvoiceSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    invoiceKey: { type: String, required: true },
    studentId: { type: ObjectId, ref: "User", required: true },
    studentName: { type: String, required: true },
    planId: { type: ObjectId, ref: "FeePlan" },
    title: { type: String, required: true, trim: true, maxlength: 150 },
    amountMinor: { type: Number, required: true, min: 1 },
    paidMinor: { type: Number, default: 0, min: 0 },
    receiptCount: { type: Number, default: 0 },
    dueDate: { type: String, required: true },
    notes: { type: String, default: "", maxlength: 2000 },
    createdBy: { type: ObjectId, ref: "User", required: true },
    isActive: { type: Boolean, default: true },
    // Made by the student import: the sheet's own status word is kept as written ("Completed",
    // "Bad debts"), and problems found in the sheet's numbers are listed for review.
    imported: { type: Boolean, default: false },
    sourceStatus: { type: String, default: "" },
    // Written off by the academy: shown as Bad debt, not Overdue, while a balance remains.
    badDebt: { type: Boolean, default: false },
    reviewNotes: { type: [String], default: [] },
  },
  { timestamps: true }
);

feeInvoiceSchema.index({ organizationId: 1, invoiceKey: 1 }, { unique: true });
feeInvoiceSchema.index({ organizationId: 1, studentId: 1, isActive: 1, dueDate: -1 });
feeInvoiceSchema.index({ organizationId: 1, isActive: 1, dueDate: 1 });
// Generating a plan's invoices twice for one due date can't bill a student twice.
feeInvoiceSchema.index(
  { organizationId: 1, planId: 1, studentId: 1, dueDate: 1 },
  { unique: true, partialFilterExpression: { isActive: true, planId: { $type: "objectId" } }, name: "one_plan_invoice_per_student_and_due_date" }
);

module.exports = tenantModel("FeeInvoice", feeInvoiceSchema);
