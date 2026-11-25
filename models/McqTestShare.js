const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const mcqTestShareSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    testId: { type: mongoose.Schema.Types.ObjectId, ref: "McqTest", required: true },
    teacherId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    sharedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    sharedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

mcqTestShareSchema.index({ testId: 1, teacherId: 1 }, { unique: true });
mcqTestShareSchema.index({ organizationId: 1, teacherId: 1 });

module.exports = tenantModel("McqTestShare", mcqTestShareSchema);
