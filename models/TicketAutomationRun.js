const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Execution log. The unique runKey stops one rule firing twice for one occurrence.
const ticketAutomationRunSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    automationId: { type: ObjectId, ref: "TicketAutomation", required: true },
    ticketId: { type: ObjectId, ref: "Ticket", required: true },
    event: { type: String, required: true },
    runKey: { type: String, required: true, unique: true },
    status: { type: String, enum: ["running", "success", "failed"], default: "running" },
    error: { type: String },
  },
  { timestamps: true }
);

ticketAutomationRunSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = tenantModel("TicketAutomationRun", ticketAutomationRunSchema);
