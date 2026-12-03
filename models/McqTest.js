const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const testQuestionSchema = new mongoose.Schema(
  {
    questionId: { type: mongoose.Schema.Types.ObjectId, ref: "McqQuestion", required: true },
    orderIndex: { type: Number, default: 0 },
  },
  { _id: false }
);

const mcqTestSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "", trim: true },
    duration: { type: Number, required: true, min: 1 },
    maxAttempts: { type: Number, default: 1, min: 1 },
    randomize: { type: Boolean, default: false },
    publishRule: { type: String, enum: ["INSTANT", "MANUAL", "SCHEDULED"], default: "INSTANT" },
    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },
    status: { type: String, enum: ["DRAFT", "SCHEDULED", "ACTIVE", "EXPIRED"], default: "DRAFT" },
    proctorWarningLimit: { type: Number, default: 5, min: 1, max: 50 },
    // MANUAL publish rule: results stay hidden from takers until a teacher publishes them.
    resultsPublished: { type: Boolean, default: false },
    shareToken: { type: String, unique: true, sparse: true },
    isDeleted: { type: Boolean, default: false },
    // Bumped on every change; collaborators send it back so stale saves are refused (utils/mcq/revisions.js).
    version: { type: Number, default: 0 },
    questions: { type: [testQuestionSchema], default: [] },
  },
  { timestamps: true }
);

mcqTestSchema.index({ organizationId: 1, isDeleted: 1, createdAt: -1 });
mcqTestSchema.index({ organizationId: 1, createdBy: 1 });
mcqTestSchema.index({ organizationId: 1, status: 1 });

module.exports = tenantModel("McqTest", mcqTestSchema);
