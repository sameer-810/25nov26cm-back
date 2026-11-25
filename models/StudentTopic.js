const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// A student's progress on one topic: pending (missed, or not yet confirmed) or completed.
// topicKey is "topic:<CourseTopic id>" when the lecture named a syllabus topic, otherwise
// "lecture:<Lecture id>", so the same topic is never completed twice for one student.
const historySchema = new mongoose.Schema(
  { action: String, note: String, byUserId: { type: ObjectId, ref: "User" }, byName: String, at: { type: Date, default: Date.now } },
  { _id: false }
);

const studentTopicSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    studentId: { type: ObjectId, ref: "User", required: true },
    courseId: { type: ObjectId, ref: "Course", default: null },
    batchId: { type: ObjectId, ref: "Batch", required: true },
    topicKey: { type: String, required: true },
    topicId: { type: ObjectId, ref: "CourseTopic", default: null },
    topicTitle: { type: String, required: true, maxlength: 300 },
    subject: { type: String, default: "", maxlength: 200 },
    originalLectureId: { type: ObjectId, ref: "Lecture", required: true },
    originalDate: { type: String, required: true },
    lecturerId: { type: ObjectId, ref: "User", default: null },
    status: { type: String, enum: ["pending", "completed"], required: true },
    completedDate: { type: String, default: "" },
    completedVia: { type: String, enum: ["", "lecture", "makeup", "manual"], default: "" },
    completedLectureId: { type: ObjectId, ref: "Lecture", default: null },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);

studentTopicSchema.index({ organizationId: 1, studentId: 1, topicKey: 1 }, { unique: true });
studentTopicSchema.index({ organizationId: 1, batchId: 1, status: 1 });
studentTopicSchema.index({ organizationId: 1, studentId: 1, status: 1, originalDate: 1 });

module.exports = tenantModel("StudentTopic", studentTopicSchema);
