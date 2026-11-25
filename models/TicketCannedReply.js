const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const ticketCannedReplySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    title: { type: String, required: true, trim: true, maxlength: 80 },
    body: { type: String, required: true, maxlength: 5000 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketCannedReplySchema.index({ organizationId: 1, title: 1 }, { unique: true });

module.exports = tenantModel("TicketCannedReply", ticketCannedReplySchema);
