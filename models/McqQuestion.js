const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const mcqQuestionSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    subject: { type: String, required: true, trim: true },
    topic: { type: String, required: true, trim: true },
    questionText: { type: String, required: true, trim: true },
    options: {
      type: [String],
      required: true,
      validate: [(arr) => Array.isArray(arr) && arr.length >= 2, "At least 2 options are required"],
    },
    correctAnswer: { type: Number, required: true, min: 0 },
    marks: { type: Number, default: 1, min: 0 },
    negativeMarks: { type: Number, default: 0, min: 0 },
    isDeleted: { type: Boolean, default: false },
    // Bumped on every change; collaborators send it back so stale saves are refused (utils/mcq/revisions.js).
    version: { type: Number, default: 0 },
  },
  { timestamps: true }
);

mcqQuestionSchema.index({ organizationId: 1, isDeleted: 1, createdAt: -1 });
mcqQuestionSchema.index({ organizationId: 1, createdBy: 1 });
mcqQuestionSchema.index({ organizationId: 1, subject: 1 });

module.exports = tenantModel("McqQuestion", mcqQuestionSchema);
