const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// Media ids whose Cloudinary deletion failed. Retried by the retention job so a
// provider outage never blocks deleting an attempt or leaves a screenshot behind.
const mcqMediaCleanupSchema = new mongoose.Schema(
  {
    mediaId: { type: String, required: true, unique: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization" },
    failures: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
  },
  { timestamps: true }
);

module.exports = tenantModel("McqMediaCleanup", mcqMediaCleanupSchema);
