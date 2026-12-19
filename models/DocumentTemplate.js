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
    // Set only on templates made before files moved to Cloudinary.
    templateHTML: { type: String, default: "" },
    // The file on Cloudinary (private) and its details.
    filePublicId: { type: String, default: "" },
    fileUrl: { type: String, default: "" },
    originalName: { type: String, default: "" },
    fileSize: { type: Number, default: 0 },
    placeholders: { type: [String], default: undefined },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

module.exports = tenantModel("DocumentTemplate", documentTemplateSchema);
