const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// A reward for a successful referral. Kept apart from fee payments: a fee concession recorded here
// is applied to fees by the admin, so the fee ledger stays the one record of money received.
const rewardSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    referralId: { type: ObjectId, ref: "Referral", required: true },
    referrerId: { type: ObjectId, ref: "User", required: true },
    newStudentId: { type: ObjectId, ref: "User" },
    courseId: { type: ObjectId, ref: "Course" },
    type: { type: String, enum: ["fee_concession", "fixed_amount", "percentage", "other"], required: true },
    amount: { type: Number, default: 0, min: 0 },
    description: { type: String, trim: true, default: "", maxlength: 500 },
    status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
    approvedBy: { type: ObjectId, ref: "User" },
    approvedAt: Date,
    remarks: { type: String, trim: true, default: "", maxlength: 500 },
    createdBy: { type: ObjectId, ref: "User", required: true },
    history: {
      type: [new mongoose.Schema({
        action: { type: String, required: true },
        byId: { type: ObjectId, ref: "User" },
        byName: { type: String, default: "" },
        note: { type: String, default: "", maxlength: 500 },
      }, { timestamps: { createdAt: true, updatedAt: false } })],
      default: [],
    },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

rewardSchema.index({ organizationId: 1, referrerId: 1, createdAt: -1 });
rewardSchema.index({ organizationId: 1, referralId: 1 });
rewardSchema.index({ organizationId: 1, status: 1, createdAt: -1 });

module.exports = tenantModel("ReferralReward", rewardSchema);
