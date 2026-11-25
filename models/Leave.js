const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");
const { LEAVE_TYPES, HALF_DAY_PERIODS } = require("../utils/leave");

const leaveSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    leaveType: {
      type: String,
      enum: LEAVE_TYPES,
      required: true,
    },
    isHalfDay: { type: Boolean, default: false },
    halfDayPeriod: { type: String, enum: [...HALF_DAY_PERIODS, ""], default: "" },
    // Calendar days requested (0.5 for a half day); used for policy limits.
    days: { type: Number, default: 1 },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    reason: { type: String, required: true },
    status: {
      type: String,
      // Cancelled: withdrawn by the person, or revoked by an admin. Like rejected, it uses no allowance.
      enum: ["pending", "approved", "rejected", "cancelled"],
      default: "pending",
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reviewNote: { type: String, default: "" },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    cancelledAt: { type: Date },
  },
  { timestamps: true }
);

leaveSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
leaveSchema.index({ userId: 1, startDate: 1 });
leaveSchema.index({ organizationId: 1, status: 1, startDate: 1, endDate: 1 });

module.exports = tenantModel("Leave", leaveSchema);
