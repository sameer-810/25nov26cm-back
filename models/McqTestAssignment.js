const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const mcqTestAssignmentSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    testId: { type: mongoose.Schema.Types.ObjectId, ref: "McqTest", required: true },
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    status: { type: String, enum: ["ASSIGNED", "IN_PROGRESS", "COMPLETED"], default: "ASSIGNED" },
    allowHomeTest: { type: Boolean, default: false },
    assignedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

mcqTestAssignmentSchema.index({ testId: 1, studentId: 1 }, { unique: true });
mcqTestAssignmentSchema.index({ organizationId: 1, studentId: 1, assignedAt: -1 });

module.exports = tenantModel("McqTestAssignment", mcqTestAssignmentSchema);
