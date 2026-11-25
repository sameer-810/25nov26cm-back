const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const mcqSettingsSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
    proctorWarningLimit: { type: Number, default: 5, min: 1, max: 50 },
    screenshotRetentionDays: { type: Number, default: 30, min: 1, max: 365 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

module.exports = tenantModel("McqSettings", mcqSettingsSchema);
