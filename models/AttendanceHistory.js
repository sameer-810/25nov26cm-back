const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const attendanceHistorySchema = new mongoose.Schema(
  {
    attendanceId: { type: mongoose.Schema.Types.ObjectId, ref: "Attendance", required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    // Null for system-generated edits (auto-absent / auto-approve jobs); set to
    // the acting user's id for manual edits.
    editedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    previousStatus: { type: String },
    newStatus: { type: String, required: true },
    reason: { type: String, default: "" },
    // The day the record is for, and the batch the editor was working in, when they chose one.
    date: { type: String, default: "" },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: "Batch", default: null },
    editedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

attendanceHistorySchema.index({ attendanceId: 1 });
attendanceHistorySchema.index({ organizationId: 1, userId: 1, editedAt: -1 });
attendanceHistorySchema.index({ organizationId: 1, editedAt: -1 });

module.exports = tenantModel("AttendanceHistory", attendanceHistorySchema);
