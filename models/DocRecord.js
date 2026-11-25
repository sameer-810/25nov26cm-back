const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const docRecordSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    documentType: {
      type: String,
      enum: ["salary_slip", "offer_letter", "onboarding_letter", "relieving_letter", "certificate"],
      required: true,
    },
    title: { type: String, required: true, trim: true },
    generatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    generatedHTML: { type: String, required: true },
  },
  { timestamps: true }
);

module.exports = tenantModel("DocRecord", docRecordSchema);
