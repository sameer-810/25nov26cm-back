const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// date is YYYY-MM-DD and times are HH:MM on the organization's clock, like attendance dates.
const lectureSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    batchId: { type: ObjectId, ref: "Batch", required: true },
    teacherId: { type: ObjectId, ref: "User", required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 }, // the lecture topic
    // What was taught: the subject or module, the syllabus topic it covers, and the portion.
    subject: { type: String, trim: true, default: "", maxlength: 200 },
    topicId: { type: ObjectId, ref: "CourseTopic", default: null },
    portion: { type: String, trim: true, default: "", maxlength: 1000 },
    // Every syllabus topic taught in this lecture, with who ticked it and when. Each lecture keeps its
    // own list, so the same topic can be taught in several lectures and batches never share one.
    // topicId above is the first of them, for screens and records made before lectures had several.
    coveredTopics: {
      type: [{ _id: false, topicId: { type: ObjectId, ref: "CourseTopic", required: true }, markedBy: { type: ObjectId, ref: "User" }, markedAt: { type: Date, default: Date.now } }],
      default: undefined,
    },
    // Topics taught that aren't in the course syllabus.
    customTopics: { type: [String], default: undefined },
    description: { type: String, default: "", maxlength: 2000 },
    date: { type: String, required: true },
    startTime: { type: String, required: true },
    endTime: { type: String, required: true },
    room: { type: String, trim: true, default: "", maxlength: 300 },
    // in_progress: a teacher's Time Tracking lecture timer is running for it.
    status: { type: String, enum: ["scheduled", "in_progress", "completed", "cancelled"], default: "scheduled" },
    notes: { type: String, default: "", maxlength: 2000 },
    createdBy: { type: ObjectId, ref: "User", required: true },
    isActive: { type: Boolean, default: true },
    // "timer": made by starting a lecture in Time Tracking. Its times are the timer's.
    source: { type: String, enum: ["schedule", "timer"], default: "schedule" },
    // The batch's students when the lecture was made: only they can be marked for it, so a student
    // who joins later is never absent from it. Lectures made before this have none and use the batch.
    eligibleStudents: { type: [ObjectId], ref: "User", default: undefined },
    // The Time Tracking timer that taught it, and what actually happened.
    timeBreakId: { type: ObjectId, ref: "TimeBreak", default: null },
    startedAt: { type: Date },
    endedAt: { type: Date },
    actualStartTime: { type: String, default: "" },
    actualEndTime: { type: String, default: "" },
    durationMinutes: { type: Number, default: 0 },
  },
  { timestamps: true }
);

lectureSchema.index({ organizationId: 1, isActive: 1, date: 1, startTime: 1 });
lectureSchema.index({ organizationId: 1, teacherId: 1, date: 1 });
lectureSchema.index({ organizationId: 1, batchId: 1, date: 1 });

module.exports = tenantModel("Lecture", lectureSchema);
