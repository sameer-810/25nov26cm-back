const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const LEVELS = ["low", "medium", "high", "urgent"];
const level = (value) => ({ type: String, enum: LEVELS, default: value });
const off = { type: Boolean, default: false };
const closureStage = () => ({ timeEntry: off, tasksDone: off, childrenClosed: off });
const closureType = () => ({ resolve: closureStage(), close: closureStage() });
// Same list as EMAIL_EVENTS in utils/tickets/config.js.
const EMAIL_EVENTS = ["created", "assigned", "status", "priority", "reply", "closed"];

const ticketConfigSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
    statuses: [
      {
        _id: false,
        key: { type: String, required: true },
        label: { type: String, required: true, trim: true, maxlength: 60 },
        type: { type: String, enum: ["open", "pending", "resolved", "closed"], required: true },
        isActive: { type: Boolean, default: true },
      },
    ],
    matrixEnabled: { type: Boolean, default: false },
    // Keyed "<urgency>_<impact>", for example high_low.
    priorityMatrix: {
      low_low: level("low"),
      low_medium: level("low"),
      low_high: level("medium"),
      medium_low: level("low"),
      medium_medium: level("medium"),
      medium_high: level("high"),
      high_low: level("medium"),
      high_medium: level("high"),
      high_high: level("urgent"),
    },
    // Status a pending ticket moves to when its requester replies; empty leaves it unchanged.
    requesterReplyStatus: { type: String, default: "open" },
    closeRequiresChildrenClosed: { type: Boolean, default: true },
    // Who receives tickets raised without an account (the public /raise-ticket form): a named agent,
    // else a member of the group in turn. With neither, the admins are told and the ticket stays unassigned.
    publicIntakeAgentId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    publicIntakeGroupId: { type: mongoose.Schema.Types.ObjectId, ref: "TicketGroup", default: null },
    // What must be finished before a ticket of each type can be resolved or closed.
    closureRules: { incident: closureType(), service_request: closureType(), major_incident: closureType() },
    // Which ticket events send email (in-app notifications are always sent).
    emailNotifications: Object.fromEntries(EMAIL_EVENTS.map((event) => [event, { type: Boolean, default: true }])),
  },
  { timestamps: true }
);

module.exports = tenantModel("TicketConfig", ticketConfigSchema);
