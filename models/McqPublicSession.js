const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const sessionQuestionSchema = new mongoose.Schema(
  {
    questionId: { type: String, required: true },
    questionText: { type: String, required: true },
    options: { type: [String], required: true },
    correctAnswer: { type: Number, required: true },
    marks: { type: Number, default: 1 },
    negativeMarks: { type: Number, default: 0 },
  },
  { _id: false }
);

// A no-login (share link) attempt. Persisted so a server restart or a second
// instance cannot reset the timer, let a student retake, or lose a completion.
const mcqPublicSessionSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    testId: { type: mongoose.Schema.Types.ObjectId, ref: "McqTest", required: true },
    testTitle: { type: String, required: true },
    testCreatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    studentId: { type: String, required: true },
    studentName: { type: String, required: true },
    status: { type: String, enum: ["IN_PROGRESS", "SUBMITTED", "TERMINATED"], default: "IN_PROGRESS" },
    startedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    duration: { type: Number, required: true },
    warningCount: { type: Number, default: 0 },
    warningLimit: { type: Number, required: true },
    questions: { type: [sessionQuestionSchema], default: [] },
  },
  { timestamps: true }
);

mcqPublicSessionSchema.index({ testId: 1, studentId: 1 }, { unique: true });
// Finished sessions are only a lock against retakes; the result lives in McqExternalAttempt.
mcqPublicSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 400 });

module.exports = tenantModel("McqPublicSession", mcqPublicSessionSchema);
