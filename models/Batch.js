const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const batchSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", required: true },
    teacherId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    batchName: { type: String, required: true, trim: true },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    schedule: { type: String, default: "" },
    students: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    status: {
      type: String,
      enum: ["active", "completed", "upcoming", "cancelled"],
      default: "upcoming",
    },
    isActive: { type: Boolean, default: true },
    // Syllabus topics a teacher ticked as done for this batch on the Syllabus page, outside any lecture.
    syllabusDone: {
      type: [{ _id: false, topicId: { type: mongoose.Schema.Types.ObjectId, ref: "CourseTopic", required: true }, markedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, markedAt: { type: Date, default: Date.now } }],
      default: undefined,
    },
  },
  { timestamps: true }
);

batchSchema.index({ organizationId: 1, status: 1 });
batchSchema.index({ organizationId: 1, courseId: 1 });
batchSchema.index({ teacherId: 1, organizationId: 1 });
batchSchema.index({ teacherId: 1, status: 1 });
batchSchema.index({ students: 1 });
batchSchema.index({ organizationId: 1, isActive: 1, teacherId: 1 });
batchSchema.index({ courseId: 1, status: 1 });

module.exports = tenantModel("Batch", batchSchema);
