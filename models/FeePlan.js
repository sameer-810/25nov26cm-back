const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Amounts are whole paise, so no rounding ever happens in the database.
const feePlanSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 150 },
    courseId: { type: ObjectId, ref: "Course" },
    batchId: { type: ObjectId, ref: "Batch" },
    amountMinor: { type: Number, required: true, min: 1 },
    createdBy: { type: ObjectId, ref: "User", required: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

feePlanSchema.index({ organizationId: 1, isActive: 1, createdAt: -1 });

module.exports = tenantModel("FeePlan", feePlanSchema);
