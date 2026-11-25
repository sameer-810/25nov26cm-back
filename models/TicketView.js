const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// A user's own saved list filters.
const ticketViewSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    userId: { type: ObjectId, ref: "User", required: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    filters: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

ticketViewSchema.index({ organizationId: 1, userId: 1, name: 1 }, { unique: true });

module.exports = tenantModel("TicketView", ticketViewSchema);
