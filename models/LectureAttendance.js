const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// One student's attendance at one lecture. A make-up is its own record (kind "makeup") with
// the date the student actually attended; it points at the missed lecture and never changes
// the original record, so the absence stays in history.
const changeSchema = new mongoose.Schema(
  { from: String, to: String, byUserId: { type: ObjectId, ref: "User" }, byName: String, at: { type: Date, default: Date.now } },
  { _id: false }
);

const lectureAttendanceSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    lectureId: { type: ObjectId, ref: "Lecture", required: true }, // the missed lecture, for a make-up
    batchId: { type: ObjectId, ref: "Batch", required: true },
    studentId: { type: ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["regular", "makeup"], default: "regular" },
    // rejected: the student checked in but the teacher denied it; it counts as not attended.
    status: { type: String, enum: ["present", "absent", "rejected"], required: true },
    // checkin: the teacher decided on the student's check-in; manual: marked without one.
    method: { type: String, enum: ["", "checkin", "manual"], default: "" },
    date: { type: String, required: true }, // when the student attended (YYYY-MM-DD)
    notes: { type: String, default: "", maxlength: 1000 },
    markedBy: { type: ObjectId, ref: "User", required: true },
    markedAt: { type: Date },
    // Make-ups (recovery sessions) only: when, how long and what was taught.
    startTime: { type: String, default: "" },
    durationMinutes: { type: Number, default: 0 },
    topicTaught: { type: String, default: "", maxlength: 300 },
    changes: { type: [changeSchema], default: [] },
  },
  { timestamps: true }
);

// One regular record and at most one make-up per student per lecture.
lectureAttendanceSchema.index({ lectureId: 1, studentId: 1, kind: 1 }, { unique: true });
lectureAttendanceSchema.index({ organizationId: 1, studentId: 1, date: 1 });
lectureAttendanceSchema.index({ organizationId: 1, batchId: 1, date: 1 });

module.exports = tenantModel("LectureAttendance", lectureAttendanceSchema);
