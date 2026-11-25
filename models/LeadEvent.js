const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// One received submission. The unique key stops a webhook retry creating a second lead.
const leadEventSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    integrationId: { type: ObjectId, ref: "LeadIntegration", required: true },
    externalId: { type: String, required: true, maxlength: 200 },
    status: { type: String, enum: ["received", "created", "merged", "failed"], default: "received" },
    enquiryId: { type: ObjectId, ref: "Enquiry" },
    error: { type: String, default: "", maxlength: 500 },
  },
  { timestamps: true }
);

leadEventSchema.index({ integrationId: 1, externalId: 1 }, { unique: true });
leadEventSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = tenantModel("LeadEvent", leadEventSchema);
