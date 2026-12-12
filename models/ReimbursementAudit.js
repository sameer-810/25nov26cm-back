const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// Append-only: every write path other than creating an entry is refused.
const reimbursementAuditSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    reimbursementId: { type: mongoose.Schema.Types.ObjectId, ref: "Reimbursement", required: true },
    action: { type: String, enum: ["submitted", "edited", "cancelled", "approvers_changed", "paid", "rejected"], required: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    byName: { type: String, default: "" },
    details: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

reimbursementAuditSchema.index({ organizationId: 1, reimbursementId: 1, createdAt: 1 });

const refuse = () => { throw new Error("Reimbursement audit entries cannot be changed or deleted"); };
reimbursementAuditSchema.pre("save", function guard(next) { return this.isNew ? next() : refuse(); });
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"]) {
  reimbursementAuditSchema.pre(op, { document: true, query: true }, refuse);
}

module.exports = tenantModel("ReimbursementAudit", reimbursementAuditSchema);
