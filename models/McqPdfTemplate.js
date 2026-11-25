const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const mcqPdfTemplateSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    // Data URL (image/png or image/jpeg) used as a full-page PDF background.
    base64: { type: String, required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

mcqPdfTemplateSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = tenantModel("McqPdfTemplate", mcqPdfTemplateSchema);
