const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const studentProgressSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", required: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: "Batch", required: true },
    attendancePercentage: { type: Number, default: 0, min: 0, max: 100 },
    assignmentsCompleted: { type: Number, default: 0, min: 0 },
    assignmentsPending: { type: Number, default: 0, min: 0 },
    teacherRating: { type: Number, default: 0, min: 0, max: 10 },
    remarks: { type: String, default: "" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

studentProgressSchema.index({ organizationId: 1, studentId: 1 });
studentProgressSchema.index({ organizationId: 1, batchId: 1 });
studentProgressSchema.index({ organizationId: 1, courseId: 1 });
studentProgressSchema.index({ studentId: 1, batchId: 1 }, { unique: true });
studentProgressSchema.index({ batchId: 1, teacherRating: -1 });

module.exports = tenantModel("StudentProgress", studentProgressSchema);
