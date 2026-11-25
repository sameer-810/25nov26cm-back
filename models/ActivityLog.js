const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const activityLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization" },
    action: { type: String, required: true },
    details: { type: String, default: "" },
    ipAddress: { type: String, default: "" },
    timestamp: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

activityLogSchema.index({ organizationId: 1, timestamp: -1 });
activityLogSchema.index({ userId: 1, timestamp: -1 });

module.exports = tenantModel("ActivityLog", activityLogSchema);
