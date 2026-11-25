const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");
const { LEAVE_TYPES } = require("../utils/leave");

const leavePolicySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    leaveType: { type: String, required: true, enum: LEAVE_TYPES },
    monthlyLimit: { type: Number, default: 0 },
    yearlyLimit: { type: Number, default: 0 },
    maxConsecutiveDays: { type: Number, default: 0 },
    carryForward: { type: Boolean, default: false },
    halfDayAllowed: { type: Boolean, default: true },
    // The policy year; null means every year. A year's own policy wins over the every-year one.
    year: { type: Number, default: null, min: 2000, max: 2100 },
    // Who it applies to; empty means everyone. A policy for chosen people wins over the everyone one.
    userIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

leavePolicySchema.index({ organizationId: 1, leaveType: 1, year: 1 });

module.exports = tenantModel("LeavePolicy", leavePolicySchema);
