const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// One block of work. Timer entries are measured by the server's clock and count at once;
// manual entries wait for a manager's approval. Entries saved before approvals existed
// have no status and read as approved, so historical totals don't change.
const historySchema = new mongoose.Schema(
  {
    action: { type: String, enum: ["started", "stopped", "auto_stopped", "submitted", "edited", "resubmitted", "approved", "rejected"], required: true },
    byUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    byName: { type: String, default: "" },
    note: { type: String, default: "", maxlength: 500 },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const timeEntrySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    date: { type: String, required: true },
    taskName: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    category: { type: String, default: "", trim: true, maxlength: 100 },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project", default: null },
    startTime: { type: String, required: true },
    endTime: { type: String, default: "" },
    overnight: { type: Boolean, default: false },
    duration: { type: Number, default: 0 },
    source: { type: String, enum: ["timer", "manual"], default: "manual" },
    // running: a timer that hasn't stopped yet; it counts nowhere until it stops.
    status: { type: String, enum: ["running", "pending", "approved", "rejected"], default: "approved" },
    startedAt: { type: Date },
    // Nobody stopped it, so it was stopped 3 hours after it started (jobs/autoClose.js).
    autoStopped: { type: Boolean, default: false },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date },
    rejectionReason: { type: String, default: "", maxlength: 500 },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);

timeEntrySchema.index({ userId: 1, date: 1 });
timeEntrySchema.index({ organizationId: 1, date: 1 });
timeEntrySchema.index({ organizationId: 1, status: 1, date: -1 });
// At most one running timer per person, enforced by the database.
timeEntrySchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { status: "running" }, name: "one_running_timer" });

module.exports = tenantModel("TimeEntry", timeEntrySchema);
