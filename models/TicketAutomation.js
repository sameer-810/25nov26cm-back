const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const EVENTS = ["created", "priority_changed", "requester_replied", "status_changed", "resolved", "reopened", "sla_warning", "sla_breached", "scheduled"];
const ACTIONS = ["set_status", "set_priority", "assign_group", "assign_agent", "add_tag", "notify_lead", "notify_admins", "notify_user"];

// A fixed list of conditions and actions, so admins can't run arbitrary logic.
const ticketAutomationSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    event: { type: String, enum: EVENTS, required: true },
    conditions: [
      {
        _id: false,
        field: { type: String, enum: ["priority", "status", "statusType", "type", "source", "categoryId", "groupId"], required: true },
        value: { type: String, required: true },
      },
    ],
    actions: [
      {
        _id: false,
        type: { type: String, enum: ACTIONS, required: true },
        value: { type: String },
      },
    ],
    // For scheduled rules: run this long after the ticket's anchor time.
    schedule: {
      anchor: { type: String, enum: ["createdAt", "updatedAt", "resolvedAt", "sla.resolutionDueAt"] },
      afterHours: { type: Number, min: 1, max: 8760 },
    },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketAutomationSchema.index({ organizationId: 1, event: 1, isActive: 1 });

module.exports = tenantModel("TicketAutomation", ticketAutomationSchema);
module.exports.ACTIONS = ACTIONS;
