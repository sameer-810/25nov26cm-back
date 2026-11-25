const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const reimbursementSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    type: { type: String, required: true },
    amount: { type: Number, required: true },
    description: { type: String, required: true },
    invoice: { type: String },
    // Set for invoices stored on Cloudinary; older invoices are files on disk.
    invoicePublicId: { type: String },
    attachments: [{ type: String }],
    extraFields: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ["pending_manager", "approved_manager", "forwarded", "approved_final", "rejected"],
      default: "pending_manager",
    },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    rejectionReason: { type: String },
    history: [
      {
        action: { type: String },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        date: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

reimbursementSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = tenantModel("Reimbursement", reimbursementSchema);
