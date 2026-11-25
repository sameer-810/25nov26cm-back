const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const ATTENDANCE_SOURCES = ["app", "manual", "biometric"];

const attendanceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    policyId: { type: mongoose.Schema.Types.ObjectId, ref: "AttendancePolicy" },
    date: { type: String, required: true },
    status: {
      type: String,
      enum: ["present", "absent", "late", "half_day", "pending"],
      default: "present",
    },
    // How the record was started and how each check-in/out was made, for the
    // audit trail: "app" (web/mobile), "manual" (staff) or "biometric". Older
    // records have none.
    source: { type: String, enum: ATTENDANCE_SOURCES },
    checkInTime: { type: String, default: "" },
    checkOutTime: { type: String, default: "" },
    sessions: [{
      checkIn: { type: Date },
      checkOut: { type: Date },
      checkInSource: { type: String, enum: ATTENDANCE_SOURCES },
      checkOutSource: { type: String, enum: ATTENDANCE_SOURCES },
    }],
    markedAt: { type: Date, default: Date.now },
    markedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

attendanceSchema.index({ userId: 1, date: 1, policyId: 1 }, { unique: true });
attendanceSchema.index({ organizationId: 1, date: 1 });

module.exports = tenantModel("Attendance", attendanceSchema);
