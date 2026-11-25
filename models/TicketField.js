const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// An admin-defined ticket field. Its key and type are fixed once created, because
// stored values depend on them.
const ticketFieldSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    key: { type: String, required: true, match: /^cf_[a-z0-9_]{1,50}$/ },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    type: { type: String, enum: ["text", "textarea", "number", "date", "select", "checkbox"], required: true },
    options: [{ type: String, trim: true, maxlength: 80 }],
    required: { type: Boolean, default: false },
    agentOnly: { type: Boolean, default: false },
    // Empty means every ticket type.
    ticketTypes: [{ type: String, enum: ["incident", "service_request", "major_incident"] }],
    section: { type: String, trim: true, maxlength: 60 },
    order: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketFieldSchema.index({ organizationId: 1, key: 1 }, { unique: true });

module.exports = tenantModel("TicketField", ticketFieldSchema);
