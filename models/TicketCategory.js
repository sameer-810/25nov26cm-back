const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

const ticketCategorySchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    subcategories: [{ type: String, trim: true, maxlength: 100 }],
    // Automatic routing for new tickets in this category.
    groupId: { type: ObjectId, ref: "TicketGroup" },
    agentId: { type: ObjectId, ref: "User" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketCategorySchema.index({ organizationId: 1, name: 1 }, { unique: true });

module.exports = tenantModel("TicketCategory", ticketCategorySchema);
