const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Time an agent spent on a ticket. Agents only.
const ticketTimeEntrySchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    ticketId: { type: ObjectId, ref: "Ticket", required: true },
    agentId: { type: ObjectId, ref: "User", required: true },
    agentName: { type: String, required: true },
    minutes: { type: Number, required: true, min: 1, max: 1440 },
    note: { type: String, trim: true, maxlength: 500 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketTimeEntrySchema.index({ ticketId: 1, isActive: 1 });

module.exports = tenantModel("TicketTimeEntry", ticketTimeEntrySchema);
