const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const PUNCH_RESULTS = [
  "pending", // stored, not yet applied
  "check_in",
  "check_out",
  "duplicate", // within the repeat window of the last check-in/out
  "unknown_device", // serial not registered (or deactivated); replayed on registration
  "unknown_user", // no member has this biometric ID; replayed when one is given it
  "rejected", // the attendance rules refused it; `reason` says why
];

// Every punch exactly as the machine sent it, and what it did to attendance.
const biometricPunchSchema = new mongoose.Schema(
  {
    serial: { type: String, required: true, trim: true },
    biometricId: { type: String, required: true, trim: true },
    // The machine's wall clock, "YYYY-MM-DD HH:MM:SS", read in the organization's time zone.
    deviceTime: { type: String, required: true },
    receivedAt: { type: Date, default: Date.now },
    raw: { type: String, default: "" },

    result: { type: String, enum: PUNCH_RESULTS, default: "pending" },
    reason: { type: String, default: "" },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization" },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    attendanceId: { type: mongoose.Schema.Types.ObjectId, ref: "Attendance" },
    punchedAt: { type: Date },
    processedAt: { type: Date },
  },
  { timestamps: true }
);

// The machine re-sends a punch until it gets our OK; this makes that harmless.
biometricPunchSchema.index({ serial: 1, biometricId: 1, deviceTime: 1 }, { unique: true });
biometricPunchSchema.index({ result: 1, deviceTime: 1 });
biometricPunchSchema.index({ organizationId: 1, deviceTime: -1 });

module.exports = tenantModel("BiometricPunch", biometricPunchSchema);
