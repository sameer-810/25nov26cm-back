const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const documentTemplateSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    documentType: {
      type: String,
      required: true,
    },
    title: { type: String, required: true, trim: true },
    templateType: { type: String, enum: ["html", "docx", "pdf"], default: "html" },
    templateFileUrl: { type: String, default: "" },
    templateHTML: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

module.exports = tenantModel("DocumentTemplate", documentTemplateSchema);
