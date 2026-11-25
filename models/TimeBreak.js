const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// Time away from work, timed by the server's clock: a break, or a lecture the person is teaching.
// Kept apart from TimeEntry so it never counts as work, never waits for approval and never
// shows up as a task. Breaks saved before lectures existed have no kind and read as breaks.
const timeBreakSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    kind: { type: String, enum: ["break", "lecture"], default: "break" },
    // Lectures only: what was taught, and the scheduled academy lecture it was, when there is one.
    title: { type: String, default: "", trim: true, maxlength: 200 },
    lectureId: { type: mongoose.Schema.Types.ObjectId, ref: "Lecture", default: null },
    // The organization's wall clock, like TimeEntry: the day the break started and HH:MM times.
    date: { type: String, required: true },
    startTime: { type: String, required: true },
    endTime: { type: String, default: "" },
    overnight: { type: Boolean, default: false },
    startedAt: { type: Date, required: true },
    endedAt: { type: Date },
    duration: { type: Number, default: 0 },
    status: { type: String, enum: ["running", "completed"], default: "running" },
  },
  { timestamps: true }
);

timeBreakSchema.index({ userId: 1, date: 1 });
timeBreakSchema.index({ organizationId: 1, date: 1 });
// At most one running break or lecture per person, enforced by the database.
timeBreakSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { status: "running" }, name: "one_running_break" });

module.exports = tenantModel("TimeBreak", timeBreakSchema);
