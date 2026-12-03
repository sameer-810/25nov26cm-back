const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// Version history of an MCQ test or question: who changed it, what, and (for questions) the text
// before the change. Written by utils/mcq/revisions.js on every change that bumps `version`.
const mcqRevisionSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    kind: { type: String, enum: ["test", "question"], required: true },
    itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
    version: { type: Number, required: true },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    action: { type: String, required: true, maxlength: 60 },
    fields: { type: [String], default: [] },
    before: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { timestamps: true }
);

mcqRevisionSchema.index({ kind: 1, itemId: 1, version: -1 });

module.exports = tenantModel("McqRevision", mcqRevisionSchema);
