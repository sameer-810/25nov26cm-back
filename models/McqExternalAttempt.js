const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const mcqExternalAttemptSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    studentName: { type: String, required: true },
    studentId: { type: String, required: true },
    testId: { type: mongoose.Schema.Types.ObjectId, ref: "McqTest", required: true },
    testTitle: { type: String, required: true },
    score: { type: Number, required: true, default: 0 },
    totalMarks: { type: Number, required: true, default: 0 },
    avgPercentage: { type: Number, required: true, default: 0 },
    warningCount: { type: Number, default: 0 },
    status: { type: String, enum: ["COMPLETED", "TERMINATED"], default: "COMPLETED" },
    submittedAt: { type: Date, default: Date.now },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

mcqExternalAttemptSchema.index({ organizationId: 1, submittedAt: -1 });
mcqExternalAttemptSchema.index({ organizationId: 1, testId: 1 });

module.exports = tenantModel("McqExternalAttempt", mcqExternalAttemptSchema);
