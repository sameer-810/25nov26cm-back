const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// One lead source for an organization. Secrets are never returned by default.
const leadIntegrationSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    provider: { type: String, enum: ["meta", "google", "whatsapp", "website"], required: true },
    isEnabled: { type: Boolean, default: false },
    // Shared with the sender: the webhook address, and Meta's verify token.
    tokenHash: { type: String, required: true, select: false },
    // AES-GCM ciphertext of { appSecret, accessToken, googleKey }.
    credentials: { type: String, default: "", select: false },
    // Portal field name to the sender's field name.
    fieldMap: { name: String, phone: String, email: String },
    defaultAssignee: { type: ObjectId, ref: "User" },
    createdBy: { type: ObjectId, ref: "User", required: true },
    lastReceivedAt: Date,
    lastError: { type: String, default: "" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

leadIntegrationSchema.index({ organizationId: 1, provider: 1 }, { unique: true });

module.exports = tenantModel("LeadIntegration", leadIntegrationSchema);
