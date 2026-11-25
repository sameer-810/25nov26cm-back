const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const orgAssetsSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
    signatureUrl: { type: String, default: "" },
    stampUrl: { type: String, default: "" },
    // Cloudinary ids of the images above, used to delete them when replaced.
    signaturePublicId: { type: String, default: "" },
    stampPublicId: { type: String, default: "" },
  },
  { timestamps: true }
);

module.exports = tenantModel("OrganizationAssets", orgAssetsSchema);
