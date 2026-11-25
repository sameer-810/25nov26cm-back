const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const attendancePolicySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, default: "Default" },
    startTime: { type: String, default: "09:00" },
    endTime: { type: String, default: "17:00" },
    attendancePolicyEnabled: { type: Boolean, default: true },
    attendanceCutoffTime: { type: String, default: "10:00" },
    lateThreshold: { type: String, default: "09:15" },
    autoApprovalTime: { type: String, default: "17:00" },
    autoAbsentEnabled: { type: Boolean, default: true },
    timezone: { type: String, default: "UTC" },
    whatsappSenderNumber: { type: String, default: "" },
    whatsappPresentTemplate: { type: String, default: "" },
    whatsappAbsentTemplate: { type: String, default: "" },
    assignedMembers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    createdByRole: { type: String, required: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

attendancePolicySchema.index({ organizationId: 1, isActive: 1 });

module.exports = tenantModel("AttendancePolicy", attendancePolicySchema);
