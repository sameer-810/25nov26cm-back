const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const answerSnapshotSchema = new mongoose.Schema(
  {
    questionId: { type: String, required: true },
    questionText: { type: String, required: true },
    options: { type: [String], required: true },
    selectedAnswer: { type: Number, default: null },
    correctAnswer: { type: Number, required: true },
    marks: { type: Number, default: 1 },
    negativeMarks: { type: Number, default: 0 },
    marksAwarded: { type: Number, default: 0 },
    isCorrect: { type: Boolean, default: false },
  },
  { _id: false }
);

// The paper as it was served at the start of the attempt. Later edits or
// deletions of a question never change how an in-flight attempt is scored or
// displayed. It holds correct answers, so it is excluded from every query
// unless a route asks for it explicitly.
const paperItemSchema = new mongoose.Schema(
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

const proctorLogSchema = new mongoose.Schema(
  {
    type: { type: String, required: true },
    message: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
    screenshotFileId: { type: String, default: null },
  },
  { _id: false }
);

const mcqAttemptSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    testId: { type: mongoose.Schema.Types.ObjectId, ref: "McqTest", required: true },
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    startedAt: { type: Date, default: Date.now },
    submittedAt: { type: Date, default: null },
    score: { type: Number, default: null },
    totalMarks: { type: Number, default: null },
    answers: { type: [answerSnapshotSchema], default: null },
    isHomeTest: { type: Boolean, default: false },
    paper: { type: [paperItemSchema], default: undefined, select: false },
    // Server-side deadline: the later of nothing, the earlier of start + duration and the test end date.
    expiresAt: { type: Date, default: null },
    timedOut: { type: Boolean, default: false },
    // true while the attempt is in progress; a partial unique index below allows
    // only one open attempt per student per test.
    isOpen: { type: Boolean, default: undefined },
    proctorWarnings: { type: Number, default: 0 },
    proctorStatus: { type: String, enum: ["CLEAN", "WARNED", "FLAGGED"], default: "CLEAN" },
    proctorLog: { type: [proctorLogSchema], default: [] },
  },
  { timestamps: true }
);

mcqAttemptSchema.index({ organizationId: 1, submittedAt: -1 });
mcqAttemptSchema.index({ testId: 1, studentId: 1 });
mcqAttemptSchema.index({ studentId: 1, startedAt: -1 });
mcqAttemptSchema.index(
  { testId: 1, studentId: 1 },
  { unique: true, partialFilterExpression: { isOpen: true }, name: "one_open_attempt_per_student_test" }
);
mcqAttemptSchema.index({ isOpen: 1, expiresAt: 1 });

module.exports = tenantModel("McqAttempt", mcqAttemptSchema);
