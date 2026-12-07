const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// One change to a student's batches or teacher, kept as the student's assignment history.
const studentAssignmentSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    studentId: { type: ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["batch_added", "batch_removed", "teacher_set", "teacher_cleared"], required: true },
    batchId: { type: ObjectId, ref: "Batch" },
    teacherId: { type: ObjectId, ref: "User" },
    previousTeacherId: { type: ObjectId, ref: "User" },
    byUserId: { type: ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

studentAssignmentSchema.index({ organizationId: 1, studentId: 1, createdAt: -1 });

module.exports = tenantModel("StudentAssignment", studentAssignmentSchema);
