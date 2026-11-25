const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const courseSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    duration: { type: String, default: "" },
    // Cover image on Cloudinary (utils/cloudinary); only the address and id are kept here.
    imageUrl: { type: String, default: "" },
    imagePublicId: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

courseSchema.index({ organizationId: 1, isActive: 1 });
courseSchema.index({ organizationId: 1, createdAt: -1 });
courseSchema.index({ createdBy: 1 });
courseSchema.index({ title: "text", description: "text" });

module.exports = tenantModel("Course", courseSchema);
