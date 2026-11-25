const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const claimPolicySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    type: { type: String, required: true },
    minAmount: { type: Number, required: true, default: 0 },
    maxAmount: { type: Number, required: true },
  },
  { timestamps: true }
);

claimPolicySchema.index({ organizationId: 1, type: 1 }, { unique: true });

module.exports = tenantModel("ClaimPolicy", claimPolicySchema);
