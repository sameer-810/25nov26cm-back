const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// A fingerprint machine. The machine cannot authenticate, so its punches count
// only once an org admin has registered its serial number to the organization.
const biometricDeviceSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    serial: { type: String, required: true, trim: true, maxlength: 64 },
    name: { type: String, trim: true, default: "", maxlength: 80 },
    isActive: { type: Boolean, default: true },
    lastSeenAt: { type: Date },
    lastPunchAt: { type: Date },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

biometricDeviceSchema.index({ serial: 1 }, { unique: true });
biometricDeviceSchema.index({ organizationId: 1 });

module.exports = tenantModel("BiometricDevice", biometricDeviceSchema);
