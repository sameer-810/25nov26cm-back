const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

const METHODS = ["cash", "upi", "bank_transfer", "card", "cheque", "other"];

// Append-only. A payment is never edited: undoing one adds a "reversal" row with
// the same positive amount, and the sparse unique key allows only one per payment.
const feePaymentSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    invoiceId: { type: ObjectId, ref: "FeeInvoice", required: true },
    studentId: { type: ObjectId, ref: "User", required: true },
    receiptKey: { type: String, required: true },
    kind: { type: String, enum: ["payment", "reversal"], default: "payment" },
    reversesId: { type: ObjectId, ref: "FeePayment" },
    amountMinor: { type: Number, required: true, min: 1 },
    date: { type: String, required: true },
    method: { type: String, enum: METHODS, required: true },
    reference: { type: String, trim: true, default: "", maxlength: 120 },
    notes: { type: String, default: "", maxlength: 2000 },
    recordedBy: { type: ObjectId, ref: "User", required: true },
    // The amount the import sheet says was already received: an opening balance, not a collection.
    imported: { type: Boolean, default: false },
  },
  { timestamps: true }
);

feePaymentSchema.index({ organizationId: 1, invoiceId: 1, createdAt: 1 });
feePaymentSchema.index({ organizationId: 1, date: 1 });
feePaymentSchema.index({ reversesId: 1 }, { unique: true, sparse: true });

module.exports = tenantModel("FeePayment", feePaymentSchema);
module.exports.METHODS = METHODS;
