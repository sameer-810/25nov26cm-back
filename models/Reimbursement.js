const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Requests raised before approvers existed keep their old status and `assignedTo`;
// they can still be paid or rejected, like a pending request.
const reimbursementSchema = new mongoose.Schema(
  {
    requestNo: { type: String },
    userId: { type: ObjectId, ref: "User", required: true },
    requesterName: { type: String, default: "" },
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    title: { type: String, default: "" },
    // The category. Named `type` because claim policies and older requests use it.
    type: { type: String, required: true },
    expenseDate: { type: Date },
    amount: { type: Number, required: true },
    description: { type: String, required: true },
    approvers: [{ type: ObjectId, ref: "User" }],
    files: [
      {
        publicId: { type: String, required: true },
        name: { type: String, required: true },
        mime: { type: String, required: true },
        size: { type: Number, required: true },
      },
    ],
    invoice: { type: String },
    // Set for invoices stored on Cloudinary; older invoices are files on disk.
    invoicePublicId: { type: String },
    attachments: [{ type: String }],
    extraFields: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ["pending", "paid", "rejected", "cancelled", "pending_manager", "approved_manager", "forwarded", "approved_final"],
      default: "pending",
    },
    // The one final decision. Written once, by a conditional update, never changed after.
    decision: {
      by: { type: ObjectId, ref: "User" },
      byName: { type: String },
      at: { type: Date },
      paidBy: { type: String },
      paidAt: { type: Date },
      reference: { type: String },
      remarks: { type: String },
      reason: { type: String },
    },
    assignedTo: { type: ObjectId, ref: "User" },
    rejectionReason: { type: String },
    history: [
      {
        action: { type: String },
        by: { type: ObjectId, ref: "User" },
        assignedTo: { type: ObjectId, ref: "User" },
        date: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

reimbursementSchema.index({ organizationId: 1, createdAt: -1 });
reimbursementSchema.index({ organizationId: 1, approvers: 1, status: 1 });
reimbursementSchema.index({ organizationId: 1, userId: 1, createdAt: -1 });
reimbursementSchema.index({ organizationId: 1, requestNo: 1 }, { unique: true, partialFilterExpression: { requestNo: { $type: "string" } } });

module.exports = tenantModel("Reimbursement", reimbursementSchema);
