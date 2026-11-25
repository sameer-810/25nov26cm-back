const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Work items inside a ticket. Agents only; requesters never receive them.
const ticketTaskSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    ticketId: { type: ObjectId, ref: "Ticket", required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    status: { type: String, enum: ["open", "done"], default: "open" },
    assigneeId: { type: ObjectId, ref: "User" },
    dueAt: Date,
    completedAt: Date,
    createdBy: { type: ObjectId, ref: "User" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketTaskSchema.index({ ticketId: 1, isActive: 1, status: 1 });

module.exports = tenantModel("TicketTask", ticketTaskSchema);
